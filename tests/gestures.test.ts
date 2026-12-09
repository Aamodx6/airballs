import test from "node:test";
import assert from "node:assert/strict";
import { analyzeHandLandmarks, type LandmarkPoint } from "../src/gestures/landmarks.ts";
import { CoordinateSmoother } from "../src/gestures/smoothing.ts";
import { GestureStateMachine } from "../src/gestures/state-machine.ts";

function makePointingHand(overrides: Partial<Record<number, LandmarkPoint>> = {}): LandmarkPoint[] {
  const pts: LandmarkPoint[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  // Wrist (0) and Middle MCP (9) define handScale = 0.2
  pts[0] = { x: 0.5, y: 0.7 };
  pts[9] = { x: 0.5, y: 0.5 };
  // Thumb folded/neutral
  pts[4] = { x: 0.45, y: 0.55 };
  // Index extended straight up: MCP(5) -> PIP(6) -> TIP(8)
  pts[5] = { x: 0.45, y: 0.5 };
  pts[6] = { x: 0.45, y: 0.42 };
  pts[8] = { x: 0.45, y: 0.3 };
  // Middle, ring, pinky curled
  pts[10] = { x: 0.5, y: 0.52 };
  pts[12] = { x: 0.5, y: 0.55 };
  pts[13] = { x: 0.55, y: 0.52 };
  pts[14] = { x: 0.55, y: 0.54 };
  pts[16] = { x: 0.55, y: 0.56 };
  pts[17] = { x: 0.6, y: 0.54 };
  pts[18] = { x: 0.6, y: 0.56 };
  pts[20] = { x: 0.6, y: 0.58 };

  for (const [idx, pt] of Object.entries(overrides)) {
    if (pt) pts[Number(idx)] = pt;
  }
  return pts;
}

function makeTwoFingerHand(): LandmarkPoint[] {
  return makePointingHand({
    10: { x: 0.5, y: 0.42 },
    12: { x: 0.5, y: 0.3 },
  });
}

function makeThreeFingerHand(): LandmarkPoint[] {
  return makePointingHand({
    10: { x: 0.5, y: 0.42 },
    12: { x: 0.5, y: 0.3 },
    14: { x: 0.55, y: 0.43 },
    16: { x: 0.55, y: 0.31 },
  });
}

function makeFistHand(): LandmarkPoint[] {
  return makePointingHand({
    4: { x: 0.53, y: 0.53 },
    6: { x: 0.45, y: 0.52 },
    8: { x: 0.45, y: 0.55 },
  });
}

function makeOpenPalmHand(): LandmarkPoint[] {
  return makePointingHand({
    4: { x: 0.32, y: 0.48 },
    10: { x: 0.5, y: 0.41 },
    12: { x: 0.5, y: 0.28 },
    14: { x: 0.55, y: 0.42 },
    16: { x: 0.55, y: 0.3 },
    18: { x: 0.6, y: 0.44 },
    20: { x: 0.6, y: 0.33 },
  });
}

test("CoordinateSmoother suppresses micro-jitter without stiction and tracks fast sweeps", () => {
  const smoother = new CoordinateSmoother();
  const initial = smoother.mapAndSmooth(0.5, 0.5, 1000);
  assert.ok(Math.abs(initial.x - 0.5) < 1e-6);
  assert.ok(Math.abs(initial.y - 0.5) < 1e-6);

  // Micro-jitter (< 0.0018 mapped) should be ignored
  const jitter = smoother.mapAndSmooth(0.5005, 0.5005, 1016);
  assert.equal(jitter.x, initial.x);
  assert.equal(jitter.y, initial.y);

  // Small intentional move should move smoothly, not stick
  const smallMove = smoother.mapAndSmooth(0.49, 0.5, 1033);
  assert.ok(smallMove.x > initial.x, "mirrored X should increase when rawX decreases");

  // Fast sweep should respond rapidly via One-Euro speed adaptation
  const sweep1 = smoother.mapAndSmooth(0.25, 0.5, 1050);
  const sweep2 = smoother.mapAndSmooth(0.25, 0.5, 1066);
  assert.ok(sweep2.x > 0.7 && sweep2.x >= sweep1.x, `expected rapid sweep response, got x=${sweep2.x}`);
});

test("analyzeHandLandmarks classifies all poses and directional point angles", () => {
  assert.equal(analyzeHandLandmarks(makePointingHand()).pose, "point");
  assert.equal(analyzeHandLandmarks(makeTwoFingerHand()).pose, "two_finger");
  assert.equal(analyzeHandLandmarks(makeThreeFingerHand()).pose, "three_finger");
  assert.equal(analyzeHandLandmarks(makeFistHand()).pose, "fist");
  assert.equal(analyzeHandLandmarks(makeOpenPalmHand()).pose, "open_palm");

  // Distance between thumb(4) and index(8) = 0.08 -> pinchRatio = 0.40 (>= 0.35, should NOT pinch)
  const loosePinchHand = makePointingHand({ 4: { x: 0.45, y: 0.38 } });
  assert.notEqual(analyzeHandLandmarks(loosePinchHand).pose, "pinch");

  // Distance = 0.06 -> pinchRatio = 0.30 (< 0.35, SHOULD pinch)
  const tightPinchHand = makePointingHand({ 4: { x: 0.45, y: 0.36 } });
  assert.equal(analyzeHandLandmarks(tightPinchHand).pose, "pinch");

  // Slight downward tilt (dx=0.10, dy=0.08) should stay neutral
  const slightTilt = makePointingHand({
    5: { x: 0.45, y: 0.5 },
    6: { x: 0.5, y: 0.54 },
    8: { x: 0.55, y: 0.58 },
  });
  assert.equal(analyzeHandLandmarks(slightTilt).pointDirection, "neutral");

  // Deliberate downward point (dx=0.04, dy=0.16) should be "down"
  const steepDown = makePointingHand({
    5: { x: 0.45, y: 0.5 },
    6: { x: 0.47, y: 0.58 },
    8: { x: 0.49, y: 0.66 },
  });
  assert.equal(analyzeHandLandmarks(steepDown).pointDirection, "down");

  // Straight up point is "up"
  assert.equal(analyzeHandLandmarks(makePointingHand()).pointDirection, "up");
});

test("GestureStateMachine triggers dwell auto-click after 1.2s within radius", () => {
  const sm = new GestureStateMachine();
  let t = 1000;

  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33) });
  }

  const before = sm.update({ pose: "point", x: 0.51, y: 0.51, timestampMs: (t += 700) });
  assert.equal(before.some((e) => e.type === "click"), false);

  const atDwell = sm.update({ pose: "point", x: 0.51, y: 0.51, timestampMs: (t += 600) });
  assert.equal(atDwell.some((e) => e.type === "click"), true);

  // Should not fire a second dwell click without moving out of radius
  const after = sm.update({ pose: "point", x: 0.51, y: 0.51, timestampMs: (t += 1500) });
  assert.equal(after.some((e) => e.type === "click"), false);
});

test("GestureStateMachine filters brief flickers and preserves pinch-click with small jitter", () => {
  const sm = new GestureStateMachine();
  let t = 1000;

  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.6 });
  }

  // 3-frame fist flicker should NOT trigger media_pause (requires 5)
  for (let i = 0; i < 3; i++) {
    const ev = sm.update({ pose: "fist", x: 0.5, y: 0.5, timestampMs: (t += 33) });
    assert.equal(ev.some((e) => e.type === "media_pause"), false);
  }

  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.6 });
  }
  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "pinch", x: 0.5, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.22 });
  }

  // Jitter 0.025 (< 0.04 drag threshold) while pinched should NOT start drag
  const moveEvents = sm.update({ pose: "pinch", x: 0.525, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.22 });
  assert.equal(moveEvents.some((e) => e.type === "drag_start"), false);

  // Release pinch -> should emit click
  const releaseEvents = [];
  for (let i = 0; i < 2; i++) {
    releaseEvents.push(...sm.update({ pose: "point", x: 0.525, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.6 }));
  }
  assert.equal(releaseEvents.some((e) => e.type === "click"), true);
  assert.equal(releaseEvents.some((e) => e.type === "drag_end"), false);
});

test("GestureStateMachine triggers drag_start, drag_move, and drag_end when moving while pinched", () => {
  const sm = new GestureStateMachine();
  let t = 1000;

  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.6 });
  }
  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "pinch", x: 0.5, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.2 });
  }

  // Move >= 0.055 after >= 160ms hold while pinched -> should start drag
  const dragEvents = sm.update({ pose: "pinch", x: 0.58, y: 0.5, timestampMs: (t += 180), pinchRatio: 0.2 });
  assert.equal(dragEvents.some((e) => e.type === "drag_start"), true);
  assert.equal(dragEvents.some((e) => e.type === "drag_move" && e.x === 0.58), true);

  const endEvents = [];
  for (let i = 0; i < 2; i++) {
    endEvents.push(...sm.update({ pose: "point", x: 0.58, y: 0.5, timestampMs: (t += 33), pinchRatio: 0.6 }));
  }
  assert.equal(endEvents.some((e) => e.type === "drag_end"), true);
  assert.equal(endEvents.some((e) => e.type === "click"), false);
});

test("GestureStateMachine handles point-up/down scroll and two-finger scroll", () => {
  const sm = new GestureStateMachine();
  let t = 1000;

  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33), pointDirection: "up" });
  }
  assert.equal(sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 500), pointDirection: "up" }).some((e) => e.type === "scroll"), false);
  const upScroll = sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 500), pointDirection: "up" });
  assert.equal(upScroll.some((e) => e.type === "scroll" && e.dy < 0), true);

  // Switch to pointing down: first frame starts timer, delayed until 1100ms
  assert.equal(sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33), pointDirection: "down" }).some((e) => e.type === "scroll"), false);
  assert.equal(sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 600), pointDirection: "down" }).some((e) => e.type === "scroll"), false);
  const downScroll = sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 600), pointDirection: "down" });
  assert.equal(downScroll.some((e) => e.type === "scroll" && e.dy > 0), true);

  // Two-finger vertical scroll locks dx=0
  for (let i = 0; i < 4; i++) {
    sm.update({ pose: "two_finger", x: 0.5, y: 0.5, timestampMs: (t += 33) });
  }
  const scrollEvents = sm.update({ pose: "two_finger", x: 0.505, y: 0.54, timestampMs: (t += 33) });
  const scrollEv = scrollEvents.find((e) => e.type === "scroll");
  assert.ok(scrollEv && scrollEv.type === "scroll");
  assert.equal(scrollEv.dx, 0);
  assert.ok(scrollEv.dy < 0);
});

test("GestureStateMachine handles three-finger tab swipe with zero cooldown", () => {
  const sm = new GestureStateMachine();
  let t = 1000;

  for (let i = 0; i < 5; i++) {
    sm.update({ pose: "three_finger", x: 0.5, y: 0.5, timestampMs: (t += 35) });
  }

  const nextEvents = sm.update({ pose: "three_finger", x: 0.75, y: 0.5, timestampMs: (t += 33) });
  assert.equal(nextEvents.some((e) => e.type === "tab_swipe" && e.direction === "next"), true);

  // Immediate swipe left without cooldown -> prev
  const prevEvents = sm.update({ pose: "three_finger", x: 0.5, y: 0.5, timestampMs: (t += 33) });
  assert.equal(prevEvents.some((e) => e.type === "tab_swipe" && e.direction === "prev"), true);
});

test("GestureStateMachine handles fist pause, fist->open_palm play, and open_palm refresh", () => {
  const sm = new GestureStateMachine();
  let t = 1000;

  // Fist (5 frames, 140ms) -> media_pause
  const fistEvents = [];
  for (let i = 0; i < 5; i++) {
    fistEvents.push(...sm.update({ pose: "fist", x: 0.5, y: 0.5, timestampMs: (t += 35) }));
  }
  assert.equal(fistEvents.some((e) => e.type === "media_pause"), true);

  // Open palm within 4s of fist (6 frames) -> media_play (and NO page_refresh)
  const playEvents = [];
  for (let i = 0; i < 6; i++) {
    playEvents.push(...sm.update({ pose: "open_palm", x: 0.5, y: 0.5, timestampMs: (t += 33) }));
  }
  assert.equal(playEvents.some((e) => e.type === "media_play"), true);
  assert.equal(playEvents.some((e) => e.type === "page_refresh"), false);

  // Leave open_palm, then re-enter open_palm without prior fist -> requires 1800ms hold for page_refresh
  for (let i = 0; i < 2; i++) {
    sm.update({ pose: "point", x: 0.5, y: 0.5, timestampMs: (t += 33) });
  }
  for (let i = 0; i < 6; i++) {
    sm.update({ pose: "open_palm", x: 0.5, y: 0.5, timestampMs: (t += 33) });
  }
  assert.equal(sm.update({ pose: "open_palm", x: 0.5, y: 0.5, timestampMs: (t += 1000) }).some((e) => e.type === "page_refresh"), false);
  assert.equal(sm.update({ pose: "open_palm", x: 0.5, y: 0.5, timestampMs: (t += 2000) }).some((e) => e.type === "page_refresh"), true);
});
