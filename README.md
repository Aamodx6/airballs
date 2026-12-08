# Airballs

Airballs is a Chrome / Edge Manifest V3 browser extension for mid-air webcam hand gesture control. It renders a white concentric virtual air cursor on web pages and translates hand poses into clicks, object dragging, scrolling, media playback, tab switching, and page refreshes—running MediaPipe hand tracking 100% locally offline.

## Features

- **White Concentric Air Cursor**: GPU-composited (`translate3d`), zero-reflow cursor overlay (`#airballs-virtual-cursor`) that works across active `http://` / `https://` tabs and fullscreen video.
- **Dwell & Pinch Clicking**: Hold the cursor still for 3 seconds to auto-click, or pinch thumb + index finger for fast click and drag-and-drop (`PointerEvent`, `MouseEvent`, and HTML5 `DragEvent`).
- **Directional & Two-Finger Scrolling**: Point upward (> 3s) to scroll up, point downward to scroll down, or use two fingers (V-sign) to scroll pages and nested containers.
- **Two-Step Media Control**: Fold your wrist (`fist`) to pause playing `<video>` / `<audio>`, then fold and open (`fist` → `open_palm`) to resume playback.
- **Tab Switching & Page Refresh**: Swipe 3 fingers left/right to switch tabs, or hold a full open palm (1.2s) to refresh the active page.
- **Live Tracker & Interaction Log**: Dedicated popup tracker window (`620×460`) with live pose/pinch telemetry, toggleable webcam feed, and a sideways interaction log storing trigger coordinates in `chrome.storage.local`.

See [docs/GESTURES.md](docs/GESTURES.md) for the full gesture table and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the tech stack and system design.

## Tech Stack

- **TypeScript** (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`)
- **Vite + Rolldown** (multi-entry MV3 bundle)
- **Chrome Extension Manifest V3** (`tabs`, `storage`, `scripting`)
- **MediaPipe Tasks Vision** (`@mediapipe/tasks-vision` + local WASM & `hand_landmarker.task` model)

## Getting Started

### 1. Install Dependencies & Build

```bash
npm install
npx tsc --noEmit
npm run build
```

This bundles `tracker.js`, `service-worker.js`, `content.js`, `manifest.json`, and local MediaPipe `wasm/` + `models/` assets into `dist/`.

### 2. Load the Extension in Chrome / Edge

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `dist/` folder.

### 3. Start Tracking

1. Click the **Airballs** toolbar icon to open the dedicated tracker popup window.
2. Click **Start Tracking** and allow webcam access when prompted.
3. Switch to any webpage tab (e.g. YouTube) and point your index finger to move the air cursor.

## Project Structure

```text
airballs/
├── docs/
│   ├── ARCHITECTURE.md        # Tech stack, architecture & system design
│   └── GESTURES.md            # Symbolic gesture reference & interaction rules
├── public/
│   ├── models/                # Local hand_landmarker.task model
│   └── wasm/                  # Local MediaPipe WASM runtime files
├── src/
│   ├── background/
│   │   └── service-worker.ts  # Launches tracker popup & handles tab switching
│   ├── gestures/
│   │   ├── landmarks.ts       # Scale/rotation-invariant finger & pinch analysis
│   │   ├── smoothing.ts       # Mirror X, active-box mapping, deadzone & adaptive EMA
│   │   └── state-machine.ts   # Pose confirmation, dwell click, scroll, media & refresh
│   ├── overlay/
│   │   ├── content.ts         # Page message/port listener, media control & toasts
│   │   ├── cursor.ts          # White concentric cursor & Pointer/Mouse/Drag/Wheel dispatch
│   │   └── tab-switcher.ts    # Placeholder for 3-finger tab overview grid
│   ├── vision/
│   │   ├── tracker-page.html  # Two-pane tracker + sideways interaction log UI
│   │   └── tracker-page.ts    # Webcam capture, MediaPipe loop, port streaming & logging
│   └── manifest.json          # MV3 manifest template
├── package.json
├── tsconfig.json
└── vite.config.ts
```
