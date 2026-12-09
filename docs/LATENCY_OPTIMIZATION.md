# Airballs Latency Optimization Report

This document evaluates the end-to-end input-to-photon latency of the Airballs Chrome extension against primary sources (MediaPipe Tasks Vision `@mediapipe/tasks-vision` v1.2.3 types/docs, Chrome MV3 / WebRTC / DOM specifications, and the One-Euro Filter CHI 2012 paper) and ranks concrete optimizations for the current implementation in `src/`.

---

## 1. Current Pipeline & Latency Bottleneck Summary

Today, each frame travels through the following pipeline:

1. **Camera Capture (`src/vision/tracker-page.ts:256-259`)**: `getUserMedia` requests `320x240` at `ideal: 30` fps (~33.3 ms frame interval).
2. **Scheduling (`src/vision/tracker-page.ts:6, 187-205, 298-305`)**: A Blob Web Worker posts a `setInterval(..., 16)` message every ~16 ms to the popup main thread, which polls `videoEl.currentTime !== lastVideoTime` (0–16 ms phase-alignment jitter).
3. **Inference (`src/vision/tracker-page.ts:226-243, 307`)**: `HandLandmarker.detectForVideo(videoEl, now)` runs synchronously on the popup's main thread (`delegate: "GPU"` with `"CPU"` fallback, `numHands: 1`, `runningMode: "VIDEO"`).
4. **Smoothing & State Machine (`src/gestures/smoothing.ts`, `src/gestures/state-machine.ts`)**: Velocity-ramped EMA (not `dt`-normalized) + `poseConfirmFrames` (2–6 frames).
5. **IPC (`src/vision/tracker-page.ts:493-548`)**: Persistent `chrome.tabs.connect` `Port` (`hand-stream`) sends `port.postMessage` per frame (~1–3 ms IPC).
6. **Content Script & DOM (`src/overlay/content.ts:104-106`, `src/overlay/cursor.ts:71-75, 269-312, 354-366`)**: Synchronously mutates cursor styles and toggles `this.el.style.display = "none"` before `document.elementFromPoint(x, y)` on **every** `cursor_move`, forcing two synchronous layout/reflows on the target webpage's main thread.

---

## 2. Ranked Highest-Impact Optimizations

| Rank | Impact | Area | Optimization | Expected Gain |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | **Critical** | DOM / Content Script (`src/overlay/cursor.ts`) | Remove `this.el.style.display = "none"` toggle in `getTargetElement()` (element already has `pointer-events: none`), and coalesce `cursor_move` / `drag_move` rendering + hit-testing to `requestAnimationFrame`. | Eliminates 2 forced synchronous reflows per frame on the active webpage; caps DOM/hit-test work to 1× per vsync. |
| **P1** | **High** | Capture & Scheduling (`src/vision/tracker-page.ts`) | Request `frameRate: { ideal: 60 }` in `getUserMedia`; replace 16 ms polling with `MediaStreamTrackProcessor` (`ReadableStream<VideoFrame>`) in a Dedicated Web Worker (or `requestVideoFrameCallback` when visible + Worker fallback when occluded). | Halves camera frame interval (~33.3 ms → ~16.7 ms on 60 fps cams), eliminates 0–16 ms timer polling jitter, and unblocks the popup UI thread. |
| **P2** | **Medium-High** | Smoothing & Gesture Latency (`src/gestures/smoothing.ts`, `src/gestures/state-machine.ts`) | Replace the `dt`-unaware velocity-ramped EMA with a `dt`-normalized **One-Euro Filter** (`mincutoff`, `beta`, `dcutoff = 1.0`), and convert `poseConfirmFrames` to time-based thresholds (or 1-frame `pinch` entry with hysteresis). | Cuts high-speed cursor lag without jitter, makes smoothing framerate-independent, and saves ~33–67 ms on clicks/gestures. |
| **P3** | **Medium** | Tracker Main Thread & IPC (`src/vision/tracker-page.ts`) | Skip `cursor_move` IPC when `(x, y)` delta is sub-pixel; avoid per-frame DOM text updates and `TriggerPoints` object allocation when not logging/visible; keep `Port` (do **not** time-batch `cursor_move`). | Reduces main-thread GC/DOM overhead in `tracker-page.html` and avoids unnecessary cross-process IPC. |

---

## 3. Detailed Technical Evaluation

### 3.1 MediaPipe HandLandmarker Inference & GPU/WASM Overhead

* **Current Setup (`src/vision/tracker-page.ts:218-246`)**:
  * Uses `@mediapipe/tasks-vision` v1.2.3 (`node_modules/@mediapipe/tasks-vision/package.json:3`).
  * `HandLandmarker.createFromOptions` configures `delegate: "GPU"` (with `"CPU"` fallback), `runningMode: "VIDEO"`, `numHands: 1`, `minHandDetectionConfidence: 0.45`, `minHandPresenceConfidence: 0.45`, `minTrackingConfidence: 0.4`.
* **`delegate: "GPU"` vs `"CPU"`**:
  * Per MediaPipe documentation and `vision.d.ts:29`, `"GPU"` runs tensor inference via WebGL2 shaders, typically 30–50% faster per frame than `"CPU"` (WASM). Airballs already prioritizes `"GPU"` with `"CPU"` fallback.
  * If inference is moved to a Dedicated Web Worker, `VisionTaskOptions.canvas` (`node_modules/@mediapipe/tasks-vision/vision.d.ts:2905`) accepts an `OffscreenCanvas` so MediaPipe initializes its WebGL2 context off the main thread.
* **`numHands: 1` and Confidence Thresholds**:
  * `numHands: 1` (`vision.d.ts:1050`) is optimal: it avoids running the 224×224 landmark model for a second hand.
  * In `"VIDEO"` mode, MediaPipe tracks the hand from the previous frame's landmarks and only re-runs the 192×192 palm detector when tracking confidence falls below `minTrackingConfidence` (`vision.d.ts:1065`, default `0.5`, currently `0.4`). Keeping `0.4`–`0.45` avoids unnecessary palm-detector re-runs during fast motion without risking severe drift.
* **`detectForVideo` Input (`HTMLVideoElement` vs `ImageBitmap` / `OffscreenCanvas` / `VideoFrame`)**:
  * `HandLandmarker.detectForVideo(videoFrame: ImageSource, timestamp: number)` (`vision.d.ts:1041`) accepts `ImageSource = TexImageSource` (`vision.d.ts:1862`).
  * On the main thread, passing `HTMLVideoElement` directly is optimal: MediaPipe uploads the decoded video frame directly to a WebGL texture (`texImage2D`) without an intermediate 2D canvas draw or `ImageBitmap` allocation.
  * Note that `detectForVideo` is **synchronous** (`vision.d.ts:1030-1031`), blocking the calling thread until inference finishes. Offloading `HandLandmarker` to a Dedicated Web Worker requires passing `ImageBitmap` or `VideoFrame` (from `MediaStreamTrackProcessor`), which are both valid `TexImageSource`s in Chromium.
* **Camera Resolution (`320x240` vs `480x360`) & `frameRate: { ideal: 60 }`**:
  * MediaPipe's palm detector downscales inputs to `192×192` and the landmark model crops/resizes to `224×224`. `320×240` minimizes `texImage2D` upload bandwidth and scaling overhead; `480×360` uploads 2.25× more pixels per frame for negligible accuracy gain unless the user sits far from the camera.
  * Requesting `frameRate: { ideal: 60 }` (currently `30` at `tracker-page.ts:257`) allows 60 Hz webcams to deliver frames every ~16.7 ms instead of ~33.3 ms while gracefully falling back to 30 Hz on 30 fps hardware.

---

### 3.2 Frame Capture & Scheduling

* **Current Setup (`src/vision/tracker-page.ts:187-216, 298-305`)**:
  * A Blob Web Worker runs `setInterval(() => postMessage(0), 16)` to drive `tick()` on the popup's main thread.
* **`requestVideoFrameCallback` (`rvfc`) vs Worker `setInterval` vs Chrome Throttling**:
  * `HTMLVideoElement.requestVideoFrameCallback` fires once per unique frame presented to the compositor, eliminating duplicate-frame polling and the 0–16 ms phase lag of a 16 ms timer, and exposes `metadata.captureTime` / `presentationTime` for exact latency telemetry.
  * **However, Chrome stops firing `rvfc` (and `requestAnimationFrame`) when a window is minimized, backgrounded, or occluded** (via Chrome's Native Window Occlusion Tracker on Windows). Because Airballs opens `tracker-page.html` as a `type: "popup"` window (`src/background/service-worker.ts:23-28`), it becomes occluded as soon as the user clicks back into their main browser window.
  * The current Blob Worker `setInterval` avoids main-thread background timer clamping, so tracking continues when occluded—at the cost of 0–16 ms polling jitter.
  * **Recommended Architecture**:
    * **Best**: Move capture + inference to a **Dedicated Web Worker** using `MediaStreamTrackProcessor` (`processor.readable` transferred to the worker). `await reader.read()` wakes immediately on every new `VideoFrame` with zero polling jitter and no compositor/visibility dependency (call `frame.close()` immediately after `detectForVideo` to prevent GPU memory leaks).
    * **Simpler incremental step**: Use `rvfc` when `!document.hidden` and fall back to the Worker `setInterval` when `document.hidden` is true.
* **`chrome.offscreen` vs `type: "popup"` Window**:
  * `chrome.offscreen.createDocument` with reason `USER_MEDIA` supports `getUserMedia` and WebGL without a visible window, and stays alive while the stream is active.
  * Trade-offs: an offscreen document has no UI (cannot prompt for camera permission—must be granted in a visible page first—and cannot display live feed/logs) and has no compositor, so `rAF`/`rvfc` are throttled to ~1 fps (making a Worker or `MediaStreamTrackProcessor` mandatory).
  * Keeping `type: "popup"` is reasonable for UX/permissions/logs, provided frame scheduling does not depend on `rvfc`/`rAF` while occluded.

---

### 3.3 IPC & DOM Rendering Latency

* **`chrome.runtime.Port.postMessage` vs Batching/Throttling (`src/vision/tracker-page.ts:493-548`)**:
  * Airballs already uses a long-lived `chrome.tabs.connect(tabId, { name: "hand-stream" })` `Port`, avoiding per-message channel handshake overhead of `tabs.sendMessage` (typical `Port` IPC latency for small payloads is ~1–3 ms).
  * **Do not time-batch `cursor_move`** (e.g., flushing every 50–100 ms), as that directly adds 50–100 ms of cursor lag. Instead, skip sending `cursor_move` when `(x, y)` has not changed beyond a tiny threshold (e.g., `< 0.0005`), and coalesce on the receiving content script.
* **Critical DOM Bottleneck in `VirtualCursor` (`src/overlay/cursor.ts:71-75, 269-312, 354-366`)**:
  * Currently, `moveNormalized(nx, ny)` runs synchronously inside `port.onMessage` (`src/overlay/content.ts:105`):
    1. `applyAppearance()` mutates `this.el.style.transform`, `backgroundColor`, `boxShadow`, and `this.dotEl.style.backgroundColor`.
    2. `dispatchMove()` calls `getTargetElement()`.
    3. `getTargetElement()` sets `this.el.style.display = "none"`, calls `document.elementFromPoint(this.x, this.y)`, and restores `this.el.style.display = prevDisplay`.
  * **Why this is expensive**: `document.elementFromPoint()` is a geometry-dependent query that forces synchronous style recalculation and layout reflow whenever styles are dirty. Mutating `this.el.style` in `applyAppearance()` and then toggling `display: none` → `elementFromPoint()` → `display: flex` **forces two synchronous reflows on the active webpage's main thread on every single `cursor_move`**.
  * **Fix 1 (Immediate)**: Delete `this.el.style.display = "none"` / `prevDisplay` from `getTargetElement()`. Both `this.el` (`cursor.ts:36`) and `this.dotEl` (`cursor.ts:56`) already have `pointerEvents: "none"`, and `document.elementFromPoint()` natively ignores elements with `pointer-events: none`.
  * **Fix 2 (`rAF` Coalescing & Style Caching)**: Buffer incoming `cursor_move` / `drag_move` coordinates and flush them inside a single `requestAnimationFrame` callback in `VirtualCursor`. Only update `backgroundColor`/`boxShadow` when `isDragging` or `isHoveringInteractive` actually changes, keeping per-frame visual updates to a compositor-only `transform: translate3d(...)` change.
  * **Tracker UI Overhead (`src/vision/tracker-page.ts:343-347, 358-364`)**: Updating 5 DOM readout elements and allocating `TriggerPoints` (5× `.toFixed(4)` objects) on every frame runs even when `showPreview` is `false` and no pose-change log is recorded. Defer `TriggerPoints` construction until a log entry is actually recorded, and throttle telemetry text updates (e.g. every 100–200 ms).

---

### 3.4 Smoothing & Prediction

* **Current Implementation (`src/gestures/smoothing.ts:53-65`)**:
  * Uses a distance-based velocity-ramped EMA: deadzone `dist < 0.0025`, then linearly ramps `alpha` from `~0.35` to `~0.92` over `dist ∈ [0.0025, 0.0475]`.
  * **Limitation**: `dist` is raw per-frame displacement without dividing by `dt`. At 30 fps vs 60 fps, the same hand speed produces 2× the `dist` and applies a different effective cutoff, and raw displacement reacts to single-frame landmark jitter spikes.
* **One-Euro Filter (Casiez, Roussel, & Vogel, CHI 2012)**:
  * Adapts the low-pass cutoff frequency $f_c$ dynamically from the **filtered** speed $|\hat{dx}_t|$:
    * $dx_t = (x_t - x_{t-1}) / \Delta t$, smoothed with a fixed derivative cutoff $d_{\text{cutoff}} \approx 1.0\text{ Hz}$ to reject single-frame noise spikes.
    * $f_{c,t} = f_{c,\min} + \beta \cdot |\hat{dx}_t|$.
    * $\tau = \frac{1}{2\pi f_{c,t}}$, $\alpha = \frac{1}{1 + \tau / \Delta t}$, $\hat{x}_t = \alpha x_t + (1 - \alpha)\hat{x}_{t-1}$.
  * **Benefits for Airballs**:
    1. **Framerate-independent** via explicit $\Delta t$.
    2. **Near-zero lag during fast sweeps** ($\alpha \to 1$ as $|\hat{dx}_t|$ grows) while **eliminating jitter at rest** (low $f_{c,\min}$, e.g. `1.0–1.5 Hz`) without a jarring `0.0025` deadzone snap.
* **Predictive Lead & `poseConfirmFrames` Tuning (`src/gestures/state-machine.ts:167-176`)**:
  * **Predictive lead** ($\hat{x}_t + \hat{v}_t \cdot t_{\text{lead}}$): Can offset ~10–16 ms of pipeline delay during fast sweeps, but risks overshoot/oscillation on sudden stops. Only consider a small, speed-gated lead *after* P0–P2 are implemented.
  * **`poseConfirmFrames`**: Currently `2` frames for `point`/`pinch` (~67 ms at 30 fps), `4` for `two_finger` (~133 ms), `5` for `fist`/`three_finger` (~167 ms), `6` for `open_palm` (~200 ms). Raising camera FPS to 60 automatically halves these latencies; converting them to **time-based** thresholds (e.g. `35 ms` for `point`/`pinch`, `90 ms` for `two_finger`, `140 ms` for `fist`/`three_finger`, `180 ms` for `open_palm`) preserves false-positive stability across 30/60 fps while keeping clicks responsive (and `pinch` already has Schmitt-trigger hysteresis `0.29`/`0.38` + pre-pinch hover freeze at `state-machine.ts:145-157`).

---

## 4. Primary Sources

1. **Local MediaPipe Tasks Vision Package (`@mediapipe/tasks-vision` v1.2.3)**:
   * `node_modules/@mediapipe/tasks-vision/package.json`
   * `node_modules/@mediapipe/tasks-vision/vision.d.ts` (`BaseOptions.delegate` L29, `HandLandmarker` L967–1066, `ImageSource = TexImageSource` L1862, `VisionTaskOptions.canvas` L2905)
2. **MediaPipe Hand Landmarker Web Guide**:
   * <https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker/web_js>
3. **Chrome Extensions `chrome.offscreen` API & MV3 Service Worker / IPC**:
   * <https://developer.chrome.com/docs/extensions/reference/api/offscreen>
   * <https://developer.chrome.com/docs/extensions/develop/concepts/messaging>
4. **`HTMLVideoElement.requestVideoFrameCallback()` & Chrome Occlusion/Throttling**:
   * <https://web.dev/articles/requestvideoframecallback-rvfc>
   * <https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback>
   * <https://developer.chrome.com/blog/timer-throttling-in-chrome-88>
5. **`MediaStreamTrackProcessor` / WebCodecs `VideoFrame`**:
   * <https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrackProcessor>
6. **DOM `document.elementFromPoint()` & `pointer-events: none`**:
   * <https://developer.mozilla.org/en-US/docs/Web/API/Document/elementFromPoint>
   * <https://developer.mozilla.org/en-US/docs/Web/CSS/pointer-events>
7. **One-Euro Filter (CHI 2012)**:
   * Casiez, G., Roussel, N., & Vogel, D. (2012). *1€ Filter: A Simple Speed-based Low-pass Filter for Noisy Input in Interactive Systems*. Proceedings of CHI 2012. <https://gery.casiez.net/1euro/>
8. **Airballs Source Files Inspected**:
   * `src/vision/tracker-page.ts`, `src/vision/tracker-page.html`
   * `src/overlay/cursor.ts`, `src/overlay/content.ts`
   * `src/background/service-worker.ts`
   * `src/gestures/smoothing.ts`, `src/gestures/state-machine.ts`, `src/gestures/landmarks.ts`
   * `src/manifest.json`
