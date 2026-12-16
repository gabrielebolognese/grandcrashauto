/**
 * F12 · Replay 2.0 export (T2): record the WebGL canvas while a replay plays once (`canvas.captureStream(30)` +
 * `MediaRecorder`, WebM VP9 → VP8 → any WebM), then hand the Blob back. The HUD is DOM, so it is never in the clip.
 */

export function exportSupported(canvas: HTMLCanvasElement): boolean {
  return typeof (canvas as { captureStream?: unknown }).captureStream === 'function' && typeof MediaRecorder !== 'undefined';
}

export function exportMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const t of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) if (MediaRecorder.isTypeSupported?.(t)) return t;
  return '';
}

/** Record the canvas until `done` resolves (or maxMs). null when the browser can't record a canvas. */
export async function recordCanvas(canvas: HTMLCanvasElement, done: Promise<unknown>, mbps: number, maxMs = 45000): Promise<Blob | null> {
  if (!exportSupported(canvas)) return null;
  const mime = exportMime();
  const stream = (canvas as HTMLCanvasElement & { captureStream(fps?: number): MediaStream }).captureStream(30);
  let rec: MediaRecorder;
  try {
    rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: mbps * 1e6 } : { videoBitsPerSecond: mbps * 1e6 });
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    return null;
  }
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  const stopped = new Promise<void>((res) => {
    rec.onstop = () => res();
  });
  rec.start(500);
  let timer = 0;
  await Promise.race([done, new Promise<void>((res) => (timer = window.setTimeout(res, maxMs)))]);
  window.clearTimeout(timer);
  if (rec.state !== 'inactive') rec.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  return new Blob(chunks, { type: mime || 'video/webm' });
}

/** Share the clip (phones: the share sheet) or download it. Needs a fresh user gesture for share on most browsers. */
export async function shareOrDownload(blob: Blob, name: string): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const file = new File([blob], name, { type: blob.type || 'video/webm' });
  const nav = navigator as Navigator & { canShare?(d: { files: File[] }): boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: 'Grand Crash Auto replay' });
      return 'shared';
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return 'cancelled';
      // not allowed (no user gesture): fall back to a download
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
  return 'downloaded';
}
