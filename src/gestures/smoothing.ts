export interface MappingConfig {
  /** Mirror X horizontally for natural mirror-view hand movement */
  mirrorX: boolean;
  /** Central active region inside camera frame [0..1] mapped to full screen */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** EMA smoothing factor in (0..1]; higher = faster response, lower = smoother */
  alpha: number;
}

const DEFAULT_MAPPING: MappingConfig = {
  mirrorX: true,
  minX: 0.18,
  maxX: 0.82,
  minY: 0.18,
  maxY: 0.82,
  alpha: 0.45,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export class CoordinateSmoother {
  private readonly cfg: MappingConfig;
  private smoothX: number | null = null;
  private smoothY: number | null = null;

  constructor(config: Partial<MappingConfig> = {}) {
    this.cfg = { ...DEFAULT_MAPPING, ...config };
  }

  public reset(): void {
    this.smoothX = null;
    this.smoothY = null;
  }

  public mapAndSmooth(rawX: number, rawY: number): { x: number; y: number } {
    const mirroredX = this.cfg.mirrorX ? 1 - rawX : rawX;

    const spanX = Math.max(this.cfg.maxX - this.cfg.minX, 0.05);
    const spanY = Math.max(this.cfg.maxY - this.cfg.minY, 0.05);

    const mappedX = clamp01((mirroredX - this.cfg.minX) / spanX);
    const mappedY = clamp01((rawY - this.cfg.minY) / spanY);

    if (this.smoothX === null || this.smoothY === null) {
      this.smoothX = mappedX;
      this.smoothY = mappedY;
    } else {
      const dist = Math.hypot(mappedX - this.smoothX, mappedY - this.smoothY);
      if (dist < 0.012) {
        return { x: this.smoothX, y: this.smoothY };
      }
      // Adaptive EMA: very steady for aiming/dwelling, responsive for hand sweeps
      const a = dist > 0.06 ? Math.min(0.65, this.cfg.alpha * 1.4) : this.cfg.alpha * 0.45;
      this.smoothX = this.smoothX + a * (mappedX - this.smoothX);
      this.smoothY = this.smoothY + a * (mappedY - this.smoothY);
    }

    return { x: this.smoothX, y: this.smoothY };
  }
}