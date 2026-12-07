# Airballs — Tech Stack, Architecture & System Design

## 1. Tech Stack

| Layer | Technology / API | Purpose |
| :--- | :--- | :--- |
| **Language & Type Checking** | TypeScript (`^7.0.2`), `strict: true`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` | Type-safe extension, vision, gesture, and DOM overlay modules ([`tsconfig.json`](../tsconfig.json)) |
| **Bundler & Build** | Vite (`^8.4.0`) + Rolldown | Multi-entry bundling (`tracker`, `service-worker`, `content`) + manifest transform plugin ([`vite.config.ts`](../vite.config.ts)) |
| **Browser Platform** | Chrome / Edge Extension Manifest V3 (`tabs`, `storage`, `scripting`, `<all_urls>`) | Cross-tab content injection, window/tab management, and local persistence ([`manifest.json`](../src/manifest.json)) |
| **Computer Vision & ML** | `@mediapipe/tasks-vision` (`^1.2.3`) + `HandLandmarker` (`hand_landmarker.task` float16) | 21-point 3D/2D hand landmark inference running locally via WebAssembly + WebGL (`GPU` delegate with `CPU` fallback) |
| **Offline ML Assets** | Local `public/wasm/*` + `public/models/hand_landmarker.task` | Bundled into `dist/wasm/` and `dist/models/` to satisfy MV3 `content_security_policy` (`'wasm-unsafe-eval'`) |
| **Capture & Timing** | `navigator.mediaDevices.getUserMedia` (`320x240`, 30 FPS) + inline Blob `Worker` | Non-overlapping ~18 FPS (`55ms`) inference loop that avoids background-tab `requestAnimationFrame` throttling |
| **IPC & Storage** | `chrome.tabs.connect` (`"hand-stream"` port), `chrome.runtime.sendMessage`, `chrome.storage.local` | Low-latency gesture streaming and persisted interaction logs (`airballs_event_logs`) |
| **DOM & Rendering** | GPU-composited `translate3d` + `will-change: transform`, `PointerEvent`, `MouseEvent`, `DragEvent`, `WheelEvent` | Zero-reflow virtual cursor rendering and realistic synthetic page interaction |

---

## 2. System Architecture

Airballs is split into three isolated Manifest V3 execution contexts:

```
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. Dedicated Popup Window (src/vision/tracker-page.html + .ts)          │
│                                                                         │
│  Webcam (320x240) ──► Blob Worker Ticker (55ms)                         │
│        │                     │                                          │
│        ▼                     ▼                                          │
│  MediaPipe HandLandmarker (GPU/CPU WASM, numHands: 1)                   │
│        │                                                                │
│        ▼                                                                │
│  landmarks.ts ──► smoothing.ts ──► state-machine.ts                     │
│  (21 pts→pose)   (mirror+EMA)     (dwell/pinch/scroll/media/refresh)    │
│        │                                                                │
│        ├──► Sideways Interaction Log UI + chrome.storage.local          │
│        │                                                                │
│        ├──► chrome.tabs.connect ("hand-stream" port) ───────────────────┼──┐
│        └──► chrome.runtime.sendMessage (tab_swipe) ─────────────────────┼─┐│
└─────────────────────────────────────────────────────────────────────────┘ ││
                                                                            ││
┌─────────────────────────────────────────────────────────────────────────┐ ││
│ 2. Background Service Worker (src/background/service-worker.ts)         │◄┘│
│  - Opens/focuses dedicated 620x460 tracker popup on toolbar icon click  │  │
│  - Handles tab_swipe (prev/next) and get_tabs via chrome.tabs API       │  │
└─────────────────────────────────────────────────────────────────────────┘  │
                                                                             │
┌─────────────────────────────────────────────────────────────────────────┐  │
│ 3. Content Script Overlay (src/overlay/content.ts + cursor.ts)          │◄─┘
│  - Runs on <all_urls> (auto-injected via chrome.scripting if needed)    │
│  - VirtualCursor: white concentric circle (GPU translate3d)             │
│  - Dispatches PointerEvent, MouseEvent, DragEvent, WheelEvent           │
│  - Controls HTMLMediaElement (<video>/<audio>) & shows toast feedback   │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Module Breakdown

- **Extension Configuration & Build**
  - [`src/manifest.json`](../src/manifest.json): Declares MV3 permissions (`tabs`, `storage`, `scripting`), `'wasm-unsafe-eval'` CSP for extension pages, `<all_urls>` content script, and web-accessible `models/*` and `wasm/*`.
  - [`vite.config.ts`](../vite.config.ts): Configures three Rollup entry points (`tracker`, `service-worker`, `content`) and rewrites `src/manifest.json` paths into `dist/manifest.json` via `copyExtensionManifest()`.

- **Vision & Tracker Host**
  - [`src/vision/tracker-page.html`](../src/vision/tracker-page.html): Two-pane popup UI (left: camera controls, live pose/direction/pinch/XY telemetry, toggleable mirrored feed; right: live Interaction Log with Copy JSON and Clear).
  - [`src/vision/tracker-page.ts`](../src/vision/tracker-page.ts): Initializes local MediaPipe WASM + model, runs the non-overlapping Web Worker loop, caches active web tab IDs via tab/window listeners, streams events over persistent `"hand-stream"` ports, pre-injects `content.js` into open tabs, and persists trigger logs.

- **Gesture Recognition Pipeline**
  - [`src/gestures/landmarks.ts`](../src/gestures/landmarks.ts): Computes palm-scale (`dist(wrist[0], middleMcp[9])`), rotation-invariant finger extension (`tipToMcp` vs `pipToMcp`), strict open-palm detection, `pinchRatio`, and index finger vector direction (`up` / `down` / `neutral`).
  - [`src/gestures/smoothing.ts`](../src/gestures/smoothing.ts): Mirrors X, maps the central camera box `[0.18..0.82]` to `[0..1]`, applies a `0.012` deadzone, and uses adaptive EMA smoothing (`0.45` base).
  - [`src/gestures/state-machine.ts`](../src/gestures/state-machine.ts): Debounces poses (`poseConfirmFrames: 3`), applies Schmitt-trigger pinch hysteresis + pre-pinch hover freeze, runs 3s dwell-click, directional up/down scroll timers, 3-finger tab swipe, two-step `fist → open_palm` media play/pause, and 1.2s sustained `open_palm` page refresh.

- **Browser & Page Execution**
  - [`src/background/service-worker.ts`](../src/background/service-worker.ts): Launches the tracker in a dedicated `popup` window (`chrome.windows.create`) and executes `switchTab()` / `getCurrentWindowTabs()`.
  - [`src/overlay/content.ts`](../src/overlay/content.ts): Guards against duplicate injection (`__airballsContentInitialized`), listens on both `"hand-stream"` ports and `onMessage`, drives `VirtualCursor`, controls `<video>`/`<audio>`, and renders status toasts.
  - [`src/overlay/cursor.ts`](../src/overlay/cursor.ts): Renders `#airballs-virtual-cursor` (white concentric circle) onto `document.fullscreenElement ?? document.documentElement` with `pointer-events: none`, dispatches `PointerEvent` + `MouseEvent` + HTML5 `DragEvent`, and scrolls nested containers before falling back to `window.scrollBy`.

---

## 4. Key System Design Decisions

1. **Dedicated Popup Window Instead of Toolbar Popup**: Toolbar popups cannot display camera permission prompts and terminate their `MediaStream` when unfocused. A `type: "popup"` window keeps `getUserMedia` alive across tab switches.
2. **Non-Overlapping Web Worker Ticker**: Chrome throttles `requestAnimationFrame` in inactive contexts. A Blob Web Worker sends the next `55ms` timeout only after `detectForVideo()` completes, preventing frame queue buildup.
3. **Cached Tab IDs + Persistent `"hand-stream"` Port**: Active `http://`/`https://` tab IDs are cached via `chrome.tabs` / `chrome.windows` events, and frames are pushed over persistent `chrome.tabs.connect` ports instead of calling `tabs.query` + `tabs.sendMessage` every frame.
4. **Scale-Invariant & Rotation-Invariant Landmarks**: Distances are normalized by `handScale` (`wrist → middleMcp`) and `tipToMcp > pipToMcp` so gestures work regardless of distance from the webcam or downward pointing angle.
5. **Pre-Pinch Hover Freeze & Hysteresis**: Locking `(x, y)` as thumb and index approach prevents downward finger curl from pulling the cursor off a target before `click` fires.
