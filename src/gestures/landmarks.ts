import type { HandPose } from "./state-machine";

export interface LandmarkPoint {
  x: number;
  y: number;
  z?: number;
}

export type PointDirection = "up" | "down" | "neutral";

export interface HandAnalysis {
  pose: HandPose;
  /** Raw index-tip or palm-anchor X in camera frame [0..1] */
  rawX: number;
  /** Raw index-tip or palm-anchor Y in camera frame [0..1] */
  rawY: number;
  extendedCount: number;
  /** Scale-normalized thumb-to-index distance ratio */
  pinchRatio: number;
  /** Direction of the index finger vector (MCP -> Tip) */
  pointDirection: PointDirection;
}

/** Distance between two 2D points */
function dist2D(a: LandmarkPoint, b: LandmarkPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Distance between two 3D landmarks (falls back to 2D if z is omitted) */
function dist3D(a: LandmarkPoint, b: LandmarkPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

/**
 * Checks whether index, middle, ring, or pinky is extended by comparing
 * fingertip-to-wrist distance against PIP joint-to-wrist distance.
 */
function isFingerExtended(
  landmarks: LandmarkPoint[],
  mcpIdx: number,
  pipIdx: number,
  tipIdx: number,
  handScale: number,
  minScaleRatio = 0.52
): boolean {
  const pip = landmarks[pipIdx];
  const tip = landmarks[tipIdx];
  const mcp = landmarks[mcpIdx];
  if (!pip || !tip || !mcp) return false;

  const tipToMcp = dist2D(tip, mcp);
  const pipToMcp = dist2D(pip, mcp);

  // Rotation-invariant: extended finger tip is clearly farther from its MCP knuckle than the PIP joint
  return tipToMcp > pipToMcp * 1.18 && tipToMcp > handScale * minScaleRatio;
}

/** Stricter check used for full open palm so relaxed/pointing hands never trigger refresh */
function isFingerStrictlyExtended(
  landmarks: LandmarkPoint[],
  mcpIdx: number,
  pipIdx: number,
  tipIdx: number,
  handScale: number
): boolean {
  const wrist = landmarks[0];
  const pip = landmarks[pipIdx];
  const tip = landmarks[tipIdx];
  const mcp = landmarks[mcpIdx];
  if (!wrist || !pip || !tip || !mcp) return false;

  const tipToWrist = dist2D(tip, wrist);
  const pipToWrist = dist2D(pip, wrist);
  const tipToMcp = dist2D(tip, mcp);

  return tipToWrist > pipToWrist * 1.14 && tipToMcp > handScale * 0.52;
}

/**
 * Checks thumb extension using distance from thumb tip (4) to index MCP (5)
 * relative to hand scale.
 */
function isThumbExtended(landmarks: LandmarkPoint[], handScale: number): boolean {
  const thumbTip = landmarks[4];
  const indexMcp = landmarks[5];
  const pinkyMcp = landmarks[17];
  if (!thumbTip || !indexMcp || !pinkyMcp) return false;

  const tipToIndexBase = dist2D(thumbTip, indexMcp);
  const tipToPinkyBase = dist2D(thumbTip, pinkyMcp);

  return tipToIndexBase > handScale * 0.42 && tipToPinkyBase > handScale * 0.75;
}

export function analyzeHandLandmarks(landmarks: LandmarkPoint[]): HandAnalysis {
  if (!landmarks || landmarks.length < 21) {
    return { pose: "none", rawX: 0.5, rawY: 0.5, extendedCount: 0, pinchRatio: 1, pointDirection: "neutral" };
  }

  const wrist = landmarks[0];
  const thumbTip = landmarks[4];
  const indexMcp = landmarks[5];
  const indexTip = landmarks[8];
  const middleMcp = landmarks[9];
  if (!wrist || !thumbTip || !indexMcp || !indexTip || !middleMcp) {
    return { pose: "none", rawX: 0.5, rawY: 0.5, extendedCount: 0, pinchRatio: 1, pointDirection: "neutral" };
  }
  const handScale = Math.max(dist2D(wrist, middleMcp), 0.05);

  const thumbExt = isThumbExtended(landmarks, handScale);
  const indexExt = isFingerExtended(landmarks, 5, 6, 8, handScale, 0.42);
  const middleExt = isFingerExtended(landmarks, 9, 10, 12, handScale, 0.56);
  const ringExt = isFingerExtended(landmarks, 13, 14, 16, handScale, 0.56);
  const pinkyExt = isFingerExtended(landmarks, 17, 18, 20, handScale, 0.54);

  const fingersExt = [indexExt, middleExt, ringExt, pinkyExt];
  const extendedCount = fingersExt.filter(Boolean).length + (thumbExt ? 1 : 0);

  // 3D scale-normalized pinch check so hand tilt/perspective doesn't skew pinch detection
  const pinchScale = Math.max(dist3D(wrist, middleMcp), 0.05);
  const pinchRatio = dist3D(thumbTip, indexTip) / pinchScale;
  const isPinching = pinchRatio < 0.35;

  // Use index fingertip (8) for pointing/pinching, middle MCP (9) for broad hand motion
  const rawX = indexExt || isPinching ? indexTip.x : middleMcp.x;
  const rawY = indexExt || isPinching ? indexTip.y : middleMcp.y;

  const isFullOpenPalm =
    thumbExt &&
    isFingerStrictlyExtended(landmarks, 5, 6, 8, handScale) &&
    isFingerStrictlyExtended(landmarks, 9, 10, 12, handScale) &&
    isFingerStrictlyExtended(landmarks, 13, 14, 16, handScale) &&
    isFingerStrictlyExtended(landmarks, 17, 18, 20, handScale);

  let pose: HandPose = "none";

  if (isPinching) {
    pose = "pinch";
  } else if (isFullOpenPalm) {
    pose = "open_palm";
  } else if (!indexExt && !middleExt && !ringExt && !pinkyExt) {
    pose = "fist";
  } else if (indexExt && middleExt && ringExt && !pinkyExt) {
    pose = "three_finger";
  } else if (indexExt && middleExt && !ringExt && !pinkyExt) {
    pose = "two_finger";
  } else if (indexExt) {
    // Keep cursor active as "point" whenever index is clearly extended (avoids dropping to "none")
    pose = "point";
  }

  // Index finger direction (from MCP 5 to Tip 8; y=0 is top, y=1 is bottom)
  const dx = indexTip.x - indexMcp.x;
  const dy = indexTip.y - indexMcp.y;
  let pointDirection: PointDirection = "neutral";
  if (dy < 0 && Math.abs(dy) > Math.abs(dx) * 1.15) {
    pointDirection = "up";
  } else if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) {
    pointDirection = "down";
  }

  return { pose, rawX, rawY, extendedCount, pinchRatio, pointDirection };
}