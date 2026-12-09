# Open-Source Solutions Research for Airballs (Chrome MV3)

This report synthesizes open-source implementations, primary specifications, and Chrome Extension MV3 patterns addressing the three remaining problem areas in Airballs:

1. **Cursor Lag** (webcam hand-tracking, Web Worker / WebCodecs capture, and 1€ smoothing)
2. **Pinch-Click & Scroll Quirks on YouTube** (Shadow DOM, `PointerEvent`/`MouseEvent` vs `chrome.debugger`, Shorts wheel handling, and 3D/palm-normalized pinch detection)
3. **Camera & Tab-Routing Hiccups in Chrome MV3** (`offscreen` vs popup occlusion, `onActivated`/`onFocusChanged`/`onUpdated`, and `Port` lifecycle)

---

## 1. Cursor Lag: Low-Latency Webcam Hand-Tracking & Smoothing

### 1.1 Primary Open-Source References
* **One Euro Filter (Official Reference & JS/TS Packages)**:
  * [`casiez/OneEuroFilter`](https://github.com/casiez/OneEuroFilter) — Reference implementation of the CHI 2012 adaptive low-pass filter by Géry Casiez et al.
  * [`1eurofilter` (npm)](https://www.npmjs.com/package/1eurofilter) and [`@webarkit/oneeurofilter-ts`](https://www.npmjs.com/package/@webarkit/oneeurofilter-ts) — TypeScript/JS packages ready for per-axis cursor smoothing.
* **MediaPipe Web Worker + `OffscreenCanvas` Sample**:
  * [`google-ai-edge/mediapipe-samples-web`](https://github.com/google-ai-edge/mediapipe-samples-web) — Official MediaPipe Tasks Vision web samples demonstrating `HandLandmarker` (`@mediapipe/tasks-vision`) with `runningMode: "VIDEO"`, `delegate: "GPU"`, and Web Worker offloading (`hand-landmarker.worker.ts`).
  * Known MediaPipe issue [`google-ai-edge/mediapipe#5320`](https://github.com/google-ai-edge/mediapipe/issues/5320) — Passing an external `HTMLCanvasElement` or `OffscreenCanvas` to vision tasks can cause MediaPipe to resize it to match input frame dimensions; keep a dedicated internal `OffscreenCanvas` for inference rather than sharing a UI canvas.
* **Hands-Free Web Cursor Projects**:
  * [`handsfreejs/handsfree`](https://github.com/handsfreejs/handsfree) — Open-source browser hand/face/pose mouse wrapper around MediaPipe that decouples inference from UI and maps pinch/palm gestures to pointer and scroll events.

### 1.2 Open-Source Best Practices for MediaPipe `HandLandmarker` Latency
1. **Replace `setInterval` Polling with `MediaStreamTrackProcessor` (`VideoFrame`) or `requestVideoFrameCallback`**:
   * `requestAnimationFrame` (`rAF`) and `HTMLVideoElement.requestVideoFrameCallback` (`rvfc`) synchronize with the display/compositor, eliminating 0–16 ms timer phase jitter.
   * **Chrome Popup/Background Caveat**: Chrome's Native Window Occlusion Tracker suspends `rAF` and `rvfc` to 0 fps when a popup window is occluded or minimized. Using **`MediaStreamTrackProcessor`** (`new MediaStreamTrackProcessor({ track })`) produces a `ReadableStream<VideoFrame>` directly from the `MediaStreamTrack` without needing a visible `<video>` paint cycle.
   * Pass the `VideoFrame` (or transferred `ImageBitmap`) directly to `handLandmarker.detectForVideo(frame, timestampMs)`—both are valid `TexImageSource`s in Chromium, avoiding `canvas.getContext('2d').getImageData()` CPU readbacks.
   * **Memory Leak Prevention**: Always call `videoFrame.close()` (or `imageBitmap.close()`) in a `finally` block immediately after `detectForVideo()` returns.
2. **Keep `runningMode: "VIDEO"`, `numHands: 1`, and `delegate: "GPU"`**:
   * `VIDEO` mode uses temporal bounding-box tracking from the previous frame, skipping the heavy 192×192 palm detector unless tracking confidence drops below `minTrackingConfidence`.
   * `numHands: 1` avoids running the 224×224 landmark model for a second hand.
   * `delegate: "GPU"` runs tensor ops on WebGL2 shaders (30–50% faster than CPU WASM). Inside a Dedicated Web Worker, pass an `OffscreenCanvas` via `VisionTaskOptions.canvas` (or initialize WebGL2 on `OffscreenCanvas`) so inference never blocks the UI thread.
3. **Use `dt`-Normalized 1€ (One Euro) Filtering Per Axis**:
   * Initialize **separate** `OneEuroFilter(freq, mincutoff, beta, dcutoff)` instances for `X` and `Y` (filtering as a single 2D vector warps diagonal motion).
   * Pass real timestamps (`performance.now() / 1000` in seconds) so smoothing adapts dynamically to variable webcam framerates (18–60 fps).
   * **Recommended Starting Parameters**: `mincutoff = 1.0` (lower to `0.3–0.6` if cursor jitters at rest), `beta = 0.007` (raise toward `0.02–0.05` to eliminate lag during fast swipes), `dcutoff = 1.0`.

---

## 2. Pinch-Click & Scroll Quirks on YouTube

### 2.1 Primary Open-Source References
* [`philc/vimium`](https://github.com/philc/vimium) & [`brookhong/Surfingkeys`](https://github.com/brookhong/Surfingkeys) — Open-source Chrome extensions that dispatch synthetic mouse/pointer sequences across complex SPAs and document YouTube Polymer/shortcut conflicts.
* [`handsfreejs/handsfree`](https://github.com/handsfreejs/handsfree) — Open-source webcam cursor extension handling pointer simulation and pinch-drag/scroll.
* **Chrome DevTools Protocol (CDP) `Input` Domain** (`chrome.debugger`) — Used by automation/accessibility extensions when `isTrusted: true` is strictly required.

### 2.2 Comparing Click & Scroll Dispatch Strategies on YouTube

| Strategy | How It Works | Pros on YouTube (`ytd-app`, `<video>`, Shorts) | Cons / Limitations |
| :--- | :--- | :--- | :--- |
| **Synthetic `PointerEvent` + `MouseEvent` Sequence** | Dispatch `pointerdown` → `mousedown` → `pointerup` → `mouseup` → `click` on hit-tested target, with `bubbles: true`, `cancelable: true`, **`composed: true`**, `view: window`, `detail: 1`, `button: 0`, `buttons: 1`, `pointerId: 1`, `pointerType: 'mouse'`, `isPrimary: true`. | Zero permissions/banners; `composed: true` crosses YouTube's Shadow DOM boundaries; works on most links and Polymer buttons. | `event.isTrusted` is `false`; some YouTube player controls / fullscreen auto-hide checks ignore untrusted events; `document.elementFromPoint` may hit an overlay `<div>` instead of inner `<button>`/`<a>`. |
| **`element.click()` Fallback** | Find closest interactive ancestor (`a[href]`, `button`, `[role="button"]`, `yt-icon-button`) and call `.click()` if synthetic `MouseEvent` didn't trigger navigation. | Triggers native anchor navigation and Polymer `on-tap` / `click` handlers reliably on links. | Does not carry `clientX`/`clientY` or pointerdown/up state (cannot drag scrubbers/sliders). |
| **`chrome.debugger` (`Input.dispatchMouseEvent` / `Input.synthesizeScrollGesture`)** | Attach CDP to `tabId` and send hardware-level `mousePressed`/`mouseReleased` or scroll gestures at viewport `(x, y)`. | **`isTrusted === true`**; native browser hit-testing, Shadow DOM, `:hover`, `<video>` scrubbers, and Shorts snap-scroll all work identically to a physical mouse. | **Major UX issue**: `chrome.debugger.attach()` displays Chrome's persistent *"Extension X is debugging this browser"* infobar (cannot be hidden) and fails if DevTools is open on the tab. |

### 2.3 YouTube-Specific Fixes (No `chrome.debugger` Required)
1. **Shadow DOM & Deep Hit-Testing**:
   * Use `composed: true` on all `PointerEvent`, `MouseEvent`, and `WheelEvent` constructors so events propagate out of Polymer/ShadyDOM shadow roots.
   * When `document.elementFromPoint(x, y)` returns a custom host element with a `shadowRoot`, recursively pierce `node.shadowRoot.elementFromPoint(x, y)` to find the deepest interactive leaf before dispatching.
2. **YouTube Shorts Wheel & Snap-Scroll**:
   * YouTube Shorts (`ytd-shorts` / `ytd-reel-video-renderer[is-active]`) intercepts wheel events to snap between videos; `window.scrollBy()` often has no effect.
   * **Fix**: On `/shorts/`, dispatch `new WheelEvent('wheel', { deltaY, deltaMode: 0, bubbles: true, cancelable: true, view: window })` directly onto `document.querySelector('ytd-reel-video-renderer[is-active]')` (or `ytd-shorts`), and fall back to clicking `button.yt-spec-button-shape-next[aria-label="Next video"]` / `"Previous video"` or calling `nextReel.scrollIntoView({ behavior: 'smooth' })`.
3. **Optional "Trusted Mode" via `chrome.debugger`**:
   * Only use `chrome.debugger` (`Input.dispatchMouseEvent` / `Input.synthesizeScrollGesture`) if offered as an opt-in setting for sites that strictly gate on `isTrusted: true`, detaching immediately or on user toggle to minimize the debugging banner.

### 2.4 3D / Palm-Normalized Pinch Detection
Open-source MediaPipe pinch detectors (e.g., `kinivi/hand-gesture-recognition-mediapipe`, `Arya920/Volume_Control_Using_hand_gesture`) avoid raw 2D `(x, y)` pixel thresholds because hand tilt (foreshortening) and camera distance distort 2D distance.

* **Option A — 3D Normalized Landmark Ratio (Recommended with `landmarks`)**:
  Compute 3D Euclidean distance (including `z`) between `THUMB_TIP` (`4`) and `INDEX_FINGER_TIP` (`8`), and divide by a rigid palm scale reference such as `dist3D(WRIST [0], INDEX_FINGER_MCP [5])` or `dist3D(WRIST [0], MIDDLE_FINGER_MCP [9])`:
  $$\text{pinchRatio} = \frac{\|\mathbf{p}_4 - \mathbf{p}_8\|_3}{\|\mathbf{p}_0 - \mathbf{p}_5\|_3}$$
  Typical pinch-enter threshold is `~0.20–0.25` with hysteresis (release above `~0.30–0.35`).
* **Option B — Metric `worldLandmarks` (Real-World Meters)**:
  MediaPipe `HandLandmarker` also outputs `results.worldLandmarks` in metric 3D space (meters, origin at palm center). `dist3D(world[4], world[8])` gives physical distance in meters (~`0.02–0.03 m` for a pinch) completely independent of camera distance.

---

## 3. Camera & Tab-Routing Hiccups in Chrome MV3

### 3.1 Webcam Stream Hosting: `chrome.offscreen` vs Dedicated Popup Window
* **Why Offscreen Documents Help (and Their Permission Gotcha)**:
  * MV3 Service Workers cannot access DOM APIs or `navigator.mediaDevices.getUserMedia()`.
  * A `chrome.offscreen` document (`reasons: ['USER_MEDIA']`) runs invisibly without a popup window and does not get occluded like a backgrounded popup, especially when paired with `MediaStreamTrackProcessor` (`VideoFrame` stream) or a Dedicated Web Worker.
  * **Critical Chrome Gotcha**: An offscreen document **cannot display a permission prompt** and fails with `NotAllowedError: Permission dismissed` if camera access hasn't been granted yet. You **must** request `getUserMedia` once from a visible extension page (popup, options, or onboarding tab) so Chrome stores the origin permission; afterward, `offscreen.html` can call `getUserMedia` silently.
* **If Keeping the Dedicated Popup Window (`chrome.windows.create({ type: 'popup' })`)**:
  * Do **not** drive capture with `rAF` or `rvfc` alone, because Chrome throttles occluded popup windows. Use `MediaStreamTrackProcessor` or a Web Worker ticker, and exclude the popup's `windowId` from active-tab tracking.

### 3.2 Reliable Active-Tab Routing (`onActivated`, `onFocusChanged`, `onUpdated`)
1. **Combine `tabs.onActivated` + `windows.onFocusChanged`**:
   * `chrome.tabs.onActivated` only fires when switching tabs *within* the same window; it does **not** fire when clicking another Chrome window.
   * `chrome.windows.onFocusChanged` catches cross-window switches. Always guard against `windowId === chrome.windows.WINDOW_ID_NONE` (and ignore Airballs' own tracker popup `windowId`).
   * **OS Quirk**: On Windows and Linux, `onFocusChanged` briefly emits `WINDOW_ID_NONE` mid-switch between two Chrome windows; debounce `WINDOW_ID_NONE` (~100–150 ms) before pausing or tearing down state.
2. **Handle SPA Navigations & Reloads via `chrome.tabs.onUpdated`**:
   * Listen for `changeInfo.status === 'complete'` **and** `changeInfo.url` (YouTube uses `history.pushState` SPA navigation without full reloads).
   * Re-verify content script readiness and re-establish the `chrome.tabs.connect` `"hand-stream"` `Port` on navigation/reload.
3. **MV3 Service Worker & `chrome.runtime.Port` Gotchas**:
   * **SW Termination**: MV3 Service Workers sleep after ~30s idle; never rely solely on in-memory `let activeTabId` in the SW—persist to `chrome.storage.local` or query `chrome.tabs.query({ active: true, lastFocusedWindow: true })` on demand.
   * **Port Disconnects & BFCache**: `chrome.tabs.connect` ports disconnect on page reload, cross-origin navigation, or BFCache (`pagehide`). Always attach `port.onDisconnect` to clean up and reconnect, and fall back to `chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })` if the receiving end does not exist.
