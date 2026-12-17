/**
 * T2-N11 · tilt your phone to tilt the world. DeviceOrientation (opt-in: iOS asks for permission on the toggle tap,
 * which must be the user gesture). Calibrated on enable: the pose you hold then = level. `x` = degrees of tilt to the
 * right of the screen, `y` = degrees tilting the top of the screen away from you, both relative to that pose and
 * corrected for the screen orientation (portrait / landscape either way).
 */
type PermissionFn = () => Promise<'granted' | 'denied' | 'default'>;

export class PhoneTilt {
  on = false;
  x = 0;
  y = 0;
  /** An event arrived since enable (no sensor = stays false: the target is left alone). */
  fresh = false;
  private b0 = NaN;
  private g0 = NaN;

  private readonly onEvent = (e: DeviceOrientationEvent): void => {
    const beta = e.beta, gamma = e.gamma;
    if (beta === null || gamma === null || beta === undefined || gamma === undefined) return;
    if (!(this.b0 === this.b0)) {
      this.b0 = beta;
      this.g0 = gamma;
    }
    const db = beta - this.b0;
    const dg = gamma - this.g0;
    const ang = screenAngle();
    // portrait: right = gamma, away = −beta (the top edge goes down as beta falls)
    let rx = dg, fy = -db;
    if (ang === 90) {
      rx = db;
      fy = dg;
    } else if (ang === 270) {
      rx = -db;
      fy = -dg;
    } else if (ang === 180) {
      rx = -dg;
      fy = db;
    }
    this.x = clamp(rx, -80, 80);
    this.y = clamp(fy, -80, 80);
    this.fresh = true;
  };

  /** 'ok' or why not. */
  async enable(): Promise<string> {
    if (typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') return 'this device has no tilt sensor';
    const req = (DeviceOrientationEvent as unknown as { requestPermission?: PermissionFn }).requestPermission;
    if (typeof req === 'function') {
      try {
        const r = await req();
        if (r !== 'granted') return 'motion access was not allowed (Settings → Safari → Motion & Orientation)';
      } catch {
        return 'motion access needs a tap on the toggle';
      }
    }
    this.b0 = this.g0 = NaN;
    this.x = this.y = 0;
    this.fresh = false;
    if (!this.on) window.addEventListener('deviceorientation', this.onEvent);
    this.on = true;
    return 'ok';
  }

  /** The pose held now = level. */
  calibrate(): void {
    this.b0 = this.g0 = NaN;
    this.x = this.y = 0;
  }

  disable(): void {
    if (this.on) window.removeEventListener('deviceorientation', this.onEvent);
    this.on = false;
    this.fresh = false;
  }
}

function screenAngle(): number {
  const so = typeof screen !== 'undefined' ? screen.orientation : undefined;
  let a = so && typeof so.angle === 'number' ? so.angle : Number((window as unknown as { orientation?: number }).orientation ?? 0);
  a = ((Math.round(a / 90) * 90) % 360 + 360) % 360;
  return a;
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
