export type HandPose =
  | "none"
  | "point"        // Index extended -> move cursor / dwell click / directional scroll
  | "pinch"        // Thumb + index close -> click / drag start
  | "two_finger"   // Index + middle extended -> scroll
  | "three_finger" // Index + middle + ring extended -> tab swipe / tab grid
  | "open_palm"    // All fingers spread -> play (after fist) or refresh page
  | "fist";        // Wrist/fingers folded -> pause media (arms play on open)

export type PointDirection = "up" | "down" | "neutral";

export type GestureEvent =
  | { type: "cursor_move"; x: number; y: number }
  | { type: "click" }
  | { type: "drag_start"; x: number; y: number }
  | { type: "drag_move"; x: number; y: number }
  | { type: "drag_end" }
  | { type: "scroll"; dx: number; dy: number }
  | { type: "tab_swipe"; direction: "prev" | "next" }
  | { type: "tab_overview_toggle" }
  | { type: "media_toggle" }
  | { type: "media_pause" }
  | { type: "media_play" }
  | { type: "page_refresh" }
  | { type: "hand_lost" }
  | { type: "tracking_paused"; paused: boolean };

export interface FrameInput {
  pose: HandPose;
  /** Normalized screen coordinates [0..1] after smoothing & active-box mapping */
  x: number;
  y: number;
  timestampMs: number;
  pinchRatio?: number;
  pointDirection?: PointDirection;
}

export interface StateMachineConfig {
  /** Consecutive frames required to confirm a pose change */
  poseConfirmFrames: number;
  /** Minimum ms between discrete actions like tab switch or media pause */
  actionCooldownMs: number;
  /** Horizontal displacement threshold [0..1] for 3-finger tab swipe */
  swipeThreshold: number;
  /** Movement [0..1] while pinched before switching from click to drag */
  dragDistanceThreshold: number;
  /** Dwell duration in ms before auto-clicking when cursor stays still */
  dwellClickMs: number;
  /** Radius in normalized [0..1] units considered "staying at the same point" */
  dwellRadius: number;
  /** Duration in ms pointing upward before scrolling up */
  upScrollDelayMs: number;
  /** Duration in ms pointing downward before scrolling down */
  downScrollDelayMs: number;
}

const DEFAULT_CONFIG: StateMachineConfig = {
  poseConfirmFrames: 3,
  actionCooldownMs: 0,
  swipeThreshold: 0.22,
  dragDistanceThreshold: 0.055,
  dwellClickMs: 1200,
  dwellRadius: 0.035,
  upScrollDelayMs: 900,
  downScrollDelayMs: 1100,
};

export class GestureStateMachine {
  private readonly cfg: StateMachineConfig;
  private candidatePose: HandPose = "none";
  private candidateCount = 0;
  private candidateStartMs = 0;
  private confirmedPose: HandPose = "none";

  private paused = false;
  private lastDiscreteActionAt = 0;

  private isPinching = false;
  private isDragging = false;
  private pinchStartX = 0;
  private pinchStartY = 0;
  private pinchStartMs = 0;

  private prevX: number | null = null;
  private prevY: number | null = null;
  private swipeAnchorX: number | null = null;

  // Dwell-to-click state
  private dwellAnchorX: number | null = null;
  private dwellAnchorY: number | null = null;
  private dwellStartMs: number | null = null;
  private dwellClicked = false;

  // Directional finger scroll state
  private upHoldStartMs: number | null = null;
  private downHoldStartMs: number | null = null;

  // Two-step media play: must form fist (wrist fold) before open_palm plays paused video
  private fistArmedForPlay = false;
  private lastFistAt = 0;

  // Require sustained open_palm hold before refreshing page
  private openPalmStartMs: number | null = null;
  private openPalmRefreshed = false;

  // Pre-pinch hover freeze coordinates
  private lockedX: number | null = null;
  private lockedY: number | null = null;
  private prevPinchRatio = 1;

  constructor(config: Partial<StateMachineConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...config };
  }

  public reset(): void {
    this.candidatePose = "none";
    this.candidateCount = 0;
    this.candidateStartMs = 0;
    this.confirmedPose = "none";
    this.isPinching = false;
    this.isDragging = false;
    this.prevX = null;
    this.prevY = null;
    this.swipeAnchorX = null;
    this.resetDwell();
    this.upHoldStartMs = null;
    this.downHoldStartMs = null;
    this.openPalmStartMs = null;
    this.openPalmRefreshed = false;
    this.lockedX = null;
    this.lockedY = null;
    this.prevPinchRatio = 1;
  }

  private resetDwell(): void {
    this.dwellAnchorX = null;
    this.dwellAnchorY = null;
    this.dwellStartMs = null;
    this.dwellClicked = false;
  }

  public update(input: FrameInput): GestureEvent[] {
    const events: GestureEvent[] = [];
    const { timestampMs, pinchRatio = 1, pointDirection = "neutral" } = input;
    let { pose, x, y } = input;
    const unfrozenX = x;
    const unfrozenY = y;

    // Schmitt-trigger hysteresis for pinch + pre-pinch hover freeze
    if (this.confirmedPose === "pinch" && pinchRatio <= 0.43) {
      pose = "pinch";
    } else if (pose === "pinch" && pinchRatio > 0.36 && this.confirmedPose !== "pinch") {
      pose = "point";
    }

    const isClosingPinch = pinchRatio < 0.52 && pinchRatio < this.prevPinchRatio - 0.015;
    this.prevPinchRatio = pinchRatio;

    if ((pinchRatio < 0.42 || isClosingPinch) && this.lockedX !== null && this.lockedY !== null && !this.isDragging) {
      x = this.lockedX;
      y = this.lockedY;
    } else if (!this.isDragging) {
      this.lockedX = x;
      this.lockedY = y;
    }

    // 1. Confirm pose across both frame count (>= 2) and time duration for framerate independence
    if (pose === this.candidatePose) {
      this.candidateCount += 1;
    } else {
      this.candidatePose = pose;
      this.candidateCount = 1;
      this.candidateStartMs = timestampMs;
    }

    const requiredConfirmMs =
      pose === "open_palm"
        ? 165
        : pose === "fist" || pose === "three_finger"
          ? 135
          : pose === "two_finger"
            ? 100
            : pose === "point" || pose === "pinch"
              ? 30
              : 65;

    if (
      this.candidateCount >= 2 &&
      timestampMs - this.candidateStartMs >= requiredConfirmMs &&
      this.confirmedPose !== this.candidatePose
    ) {
      const prevConfirmed = this.confirmedPose;
      this.confirmedPose = this.candidatePose;
      this.onPoseTransition(prevConfirmed, this.confirmedPose, x, y, timestampMs, events);
    }

    if (this.paused) {
      this.prevX = x;
      this.prevY = y;
      return events;
    }

    const dx = this.prevX === null ? 0 : x - this.prevX;
    const dy = this.prevY === null ? 0 : y - this.prevY;

    switch (this.confirmedPose) {
      case "point": {
        events.push({ type: "cursor_move", x, y });
        this.updateDwellClick(x, y, timestampMs, events);
        this.updateDirectionalScroll(pointDirection, timestampMs, events);
        break;
      }

      case "pinch": {
        this.resetDwell();
        this.upHoldStartMs = null;
        this.downHoldStartMs = null;
        const dist = Math.hypot(unfrozenX - this.pinchStartX, unfrozenY - this.pinchStartY);
        const heldMs = timestampMs - this.pinchStartMs;
        if (!this.isDragging && heldMs >= 160 && dist >= this.cfg.dragDistanceThreshold) {
          this.isDragging = true;
          events.push({ type: "drag_start", x: this.pinchStartX, y: this.pinchStartY });
        }
        if (this.isDragging) {
          events.push({ type: "drag_move", x: unfrozenX, y: unfrozenY });
        }
        break;
      }

      case "two_finger": {
        this.resetDwell();
        this.upHoldStartMs = null;
        this.downHoldStartMs = null;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        if (absDx < 0.0006 && absDy < 0.0006) break;
        const scrollDx = absDx >= absDy * 1.4 ? dx * 1150 : absDy >= absDx * 1.4 ? 0 : dx * 1150;
        const scrollDy = absDy >= absDx * 1.4 ? -dy * 1150 : absDx >= absDy * 1.4 ? 0 : -dy * 1150;
        events.push({ type: "scroll", dx: scrollDx, dy: scrollDy });
        break;
      }

      case "three_finger": {
        this.resetDwell();
        this.upHoldStartMs = null;
        this.downHoldStartMs = null;
        if (this.swipeAnchorX === null) {
          this.swipeAnchorX = x;
        }
        const deltaX = x - this.swipeAnchorX;
        if (
          Math.abs(deltaX) >= this.cfg.swipeThreshold &&
          timestampMs - this.lastDiscreteActionAt >= this.cfg.actionCooldownMs
        ) {
          this.lastDiscreteActionAt = timestampMs;
          this.swipeAnchorX = x;
          events.push({
            type: "tab_swipe",
            direction: deltaX > 0 ? "next" : "prev",
          });
        }
        break;
      }

      case "fist": {
        this.resetDwell();
        this.upHoldStartMs = null;
        this.downHoldStartMs = null;
        break;
      }

      case "open_palm": {
        this.resetDwell();
        this.upHoldStartMs = null;
        this.downHoldStartMs = null;
        if (pose === "open_palm" && this.openPalmStartMs !== null && !this.openPalmRefreshed) {
          if (
            timestampMs - this.openPalmStartMs >= 1800 &&
            timestampMs - this.lastDiscreteActionAt >= this.cfg.actionCooldownMs
          ) {
            this.openPalmRefreshed = true;
            this.lastDiscreteActionAt = timestampMs;
            events.push({ type: "page_refresh" });
          }
        }
        break;
      }

      case "none":
      default:
        this.resetDwell();
        this.upHoldStartMs = null;
        this.downHoldStartMs = null;
        break;
    }

    this.prevX = x;
    this.prevY = y;
    return events;
  }

  private updateDwellClick(x: number, y: number, timestampMs: number, events: GestureEvent[]): void {
    if (this.dwellAnchorX === null || this.dwellAnchorY === null || this.dwellStartMs === null) {
      this.dwellAnchorX = x;
      this.dwellAnchorY = y;
      this.dwellStartMs = timestampMs;
      this.dwellClicked = false;
      return;
    }

    const moved = Math.hypot(x - this.dwellAnchorX, y - this.dwellAnchorY);
    if (moved > this.cfg.dwellRadius) {
      this.dwellAnchorX = x;
      this.dwellAnchorY = y;
      this.dwellStartMs = timestampMs;
      this.dwellClicked = false;
      return;
    }

    if (!this.dwellClicked && timestampMs - this.dwellStartMs >= this.cfg.dwellClickMs) {
      this.dwellClicked = true;
      events.push({ type: "click" });
    }
  }

  private updateDirectionalScroll(
    direction: PointDirection,
    timestampMs: number,
    events: GestureEvent[]
  ): void {
    if (direction === "up") {
      this.downHoldStartMs = null;
      if (this.upHoldStartMs === null) {
        this.upHoldStartMs = timestampMs;
      } else if (timestampMs - this.upHoldStartMs >= this.cfg.upScrollDelayMs) {
        events.push({ type: "scroll", dx: 0, dy: -28 });
      }
      return;
    }

    if (direction === "down") {
      this.upHoldStartMs = null;
      if (this.downHoldStartMs === null) {
        this.downHoldStartMs = timestampMs;
      } else if (timestampMs - this.downHoldStartMs >= this.cfg.downScrollDelayMs) {
        events.push({ type: "scroll", dx: 0, dy: 28 });
      }
      return;
    }

    this.upHoldStartMs = null;
    this.downHoldStartMs = null;
    this.openPalmStartMs = null;
    this.openPalmRefreshed = false;
    this.lockedX = null;
    this.lockedY = null;
    this.prevPinchRatio = 1;
  }

  private onPoseTransition(
    fromPose: HandPose,
    toPose: HandPose,
    x: number,
    y: number,
    timestampMs: number,
    events: GestureEvent[]
  ): void {
    // Release pinch / click / drag when leaving pinch pose
    if (fromPose === "pinch" && this.isPinching) {
      this.isPinching = false;
      if (this.isDragging) {
        this.isDragging = false;
        events.push({ type: "drag_end" });
      } else {
        events.push({ type: "click" });
      }
    }

    // Enter pinch
    if (toPose === "pinch" && !this.paused) {
      this.isPinching = true;
      this.isDragging = false;
      this.pinchStartX = x;
      this.pinchStartY = y;
      this.pinchStartMs = timestampMs;
    }

    // Reset 3-finger swipe anchor when entering three_finger pose
    if (toPose === "three_finger") {
      this.swipeAnchorX = x;
    } else {
      this.swipeAnchorX = null;
    }

    // Fist: pause playing media once on pose entry (no cooldown between transitions)
    if (toPose === "fist" && !this.paused) {
      if (timestampMs - this.lastDiscreteActionAt >= this.cfg.actionCooldownMs) {
        this.lastDiscreteActionAt = timestampMs;
        this.fistArmedForPlay = true;
        this.lastFistAt = timestampMs;
        events.push({ type: "media_pause" });
      }
    }

    // Open palm: if preceded by fist (wrist fold) within 4s, play paused media immediately;
    // otherwise require a sustained 1.2s hold in update() before refreshing the page
    if (toPose === "open_palm") {
      if (this.fistArmedForPlay && timestampMs - this.lastFistAt <= 4000) {
        this.fistArmedForPlay = false;
        this.openPalmStartMs = null;
        this.openPalmRefreshed = true;
        this.lastDiscreteActionAt = timestampMs;
        events.push({ type: "media_play" });
        return;
      }
      this.openPalmStartMs = timestampMs;
      this.openPalmRefreshed = false;
    } else {
      this.openPalmStartMs = null;
      this.openPalmRefreshed = false;
    }
  }
}
