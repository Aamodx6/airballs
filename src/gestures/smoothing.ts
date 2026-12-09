export interface MappingConfig {
  /** Mirror X horizontally for natural mirror-view hand movement */
  mirrorX: boolean;
  /** Central active region inside camera frame [0..1] mapped to full screen */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** Legacy EMA smoothing factor (kept for config compatibility) */
  alpha: number;
  /** One-Euro Filter minimum cutoff frequency in Hz (lower = smoother when still) */
  minCutoff: number;
  /** One-Euro Filter speed coefficient (higher = less lag during fast sweeps) */
  beta: number;
  /** One-Euro Filter derivative cutoff frequency in Hz */
  dCutoff: number;
}

const DEFAULT_MAPPING: MappingConfig = {
  mirrorX: true,
  minX: 0.14,
  maxX: 0.86,
  minY: 0.14,
  maxY: 0.86,
  alpha: 0.68,
  minCutoff: 1.5,
  beta: 28.0,
  dCutoff: 3.0,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothingFactor(dt: number, cutoff: number): number {
  const r = 2 * Math.PI * cutoff * dt;
  return r / (r + 1);
}

export class CoordinateSmoother {
  private readonly cfg: MappingConfig;
  private smoothX: number | null = null;
  private smoothY: number | null = null;
  private edx = 0;
  private edy = 0;
  private lastTimestampMs: number | null = null;

  constructor(config: Partial<MappingConfig> = {}) {
    this.cfg = { ...DEFAULT_MAPPING, ...config };
  }

  public reset(): void {
    this.smoothX = null;
    this.smoothY = null;
    this.edx = 0;
    this.edy = 0;
    this.lastTimestampMs = null;
  }

  public mapAndSmooth(
    rawX: number,
    rawY: number,
    timestampMs: number = performance.now()
  ): { x: number; y: number } {
    const mirroredX = this.cfg.mirrorX ? 1 - rawX : rawX;

    const spanX = Math.max(this.cfg.maxX - this.cfg.minX, 0.05);
    const spanY = Math.max(this.cfg.maxY - this.cfg.minY, 0.05);

    const mappedX = clamp01((mirroredX - this.cfg.minX) / spanX);
    const mappedY = clamp01((rawY - this.cfg.minY) / spanY);

    if (this.smoothX === null || this.smoothY === null || this.lastTimestampMs === null) {
      this.smoothX = mappedX;
      this.smoothY = mappedY;
      this.edx = 0;
      this.edy = 0;
      this.lastTimestampMs = timestampMs;
      return { x: this.smoothX, y: this.smoothY };
    }

    const dt = Math.min(0.25, Math.max(1 / 240, (timestampMs - this.lastTimestampMs) / 1000));
    this.lastTimestampMs = timestampMs;

    const dist = Math.hypot(mappedX - this.smoothX, mappedY - this.smoothY);
    if (dist < 0.0022) {
      this.edx = 0;
      this.edy = 0;
      return { x: this.smoothX, y: this.smoothY };
    }

    // One-Euro Filter (Casiez et al., CHI 2012): dt-normalized adaptive cutoff
    const dx = (mappedX - this.smoothX) / dt;
    const dy = (mappedY - this.smoothY) / dt;
    const aD = smoothingFactor(dt, this.cfg.dCutoff);
    this.edx = this.edx + aD * (dx - this.edx);
    this.edy = this.edy + aD * (dy - this.edy);

    const speed = Math.hypot(this.edx, this.edy);
    const cutoff = this.cfg.minCutoff + this.cfg.beta * speed;
    const a = smoothingFactor(dt, cutoff);

    this.smoothX = this.smoothX + a * (mappedX - this.smoothX);
    this.smoothY = this.smoothY + a * (mappedY - this.smoothY);

    return { x: this.smoothX, y: this.smoothY };
  }
}
