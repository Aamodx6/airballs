# Airballs Symbolic Gesture Guide

Airballs works with **either hand** (left or right) using scale-normalized 2D hand landmarks in [`landmarks.ts`](../src/gestures/landmarks.ts) and a temporal state machine in [`state-machine.ts`](../src/gestures/state-machine.ts).

## Symbolic Gestures & Screen Actions

| Symbol | Gesture | Detection Rule | Screen Action | Code |
| :--- | :--- | :--- | :--- | :--- |
| ☝️ | **Point** (`point`) | Index extended; middle & ring curled | Moves the white concentric air cursor across the active tab | [`cursor.ts`](../src/overlay/cursor.ts) (`moveNormalized`) |
| ⏱️ | **Dwell (> 3s)** | Cursor stays within `2.8%` radius for `>= 3s` | **Auto-Click** at cursor position (`pointerdown` → `mousedown` → `pointerup` → `mouseup` → `click`) | [`state-machine.ts`](../src/gestures/state-machine.ts) (`updateDwellClick`) |
| ☝️⬆️ | **Point Up (> 3s)** | Index finger angled upward (`dy < 0`) for `>= 3s` | **Scroll Up** continuously | [`state-machine.ts`](../src/gestures/state-machine.ts) (`updateDirectionalScroll`) |
| ☝️⬇️ | **Point Down** | Index finger angled downward (`dy > 0`, even tilted) for `>= 350ms` | **Scroll Down** continuously | [`state-machine.ts`](../src/gestures/state-machine.ts) (`updateDirectionalScroll`) |
| 🤏 | **Pinch Tap** (`pinch` → release) | Thumb tip & index tip close (`ratio < 0.45`), released before 3% movement | **Fast Click** at cursor position | [`cursor.ts`](../src/overlay/cursor.ts) (`click`) |
| 🤏↔️ | **Pinch & Move** (`pinch` + move) | Thumb + index pinched and moved `>= 3%` of viewport | **Drag / Move objects** (`pointerdown`/`mousedown`, `pointermove`/`mousemove`, plus HTML5 `DragEvent` for `draggable="true"`) | [`cursor.ts`](../src/overlay/cursor.ts) (`startDrag`, `moveDrag`, `endDrag`) |
| ✌️ | **V-Sign / Two Fingers** (`two_finger`) | First 2 fingers (index + middle) extended, either hand; ring & pinky curled | **Scroll** page or nested scrollable container (`WheelEvent` + `scrollBy`) | [`cursor.ts`](../src/overlay/cursor.ts) (`scroll`) |
| 🤟 | **Three Fingers Swipe** (`three_finger`) | Index, middle & ring extended; pinky curled + horizontal swipe `>= 16%` | **Switch Tabs** (left = previous tab, right = next tab; `650ms` cooldown) | [`service-worker.ts`](../src/background/service-worker.ts) (`switchTab`) |
| ✊ | **Wrist Fold / Fist** (`fist`) | 4 main fingers curled | **Pause Media** (`<video>` / `<audio>` on active page) and arms play | [`content.ts`](../src/overlay/content.ts) (`pauseMediaPlayback`) |
| ✊→✋ | **Fold then Open** (`fist` → `open_palm`) | Form `fist` then open hand within `4s` | **Play Paused Media** (`<video>` / `<audio>`) | [`content.ts`](../src/overlay/content.ts) (`playMediaPlayback`) |
| ✋ | **Full Open Palm** (`open_palm`) | 4+ fingers extended (without prior `fist`) | **Refresh Active Page** (`chrome.tabs.reload`, `2s` cooldown) | [`tracker-page.ts`](../src/vision/tracker-page.ts) (`sendToTab`) |
| 👋❌ | **Hand Disappeared** | No hand detected in camera frame | **Hide Cursor** immediately | [`content.ts`](../src/overlay/content.ts) (`hand_lost`) |

## How Click & Screen Features Work

1. **Cursor Movement (`point` ☝️)**:
   - MediaPipe extracts 21 hand landmarks at ~13 FPS (`320x240` webcam) in [`tracker-page.ts`](../src/vision/tracker-page.ts).
   - [`smoothing.ts`](../src/gestures/smoothing.ts) mirrors X, maps the central camera box `[0.2..0.8]` to `[0..1]`, and applies EMA smoothing (`alpha = 0.28`).
   - [`cursor.ts`](../src/overlay/cursor.ts) positions `#airballs-virtual-cursor` (a white concentric circle) using `translate3d` and dispatches `pointerover`/`mouseover` and `pointermove`/`mousemove` to the element under the cursor.

2. **Click Accuracy (`pinch` 🤏)**:
   - When thumb and index finger pinch together, [`state-machine.ts`](../src/gestures/state-machine.ts) **freezes cursor movement** until the drag threshold (`3%`) is crossed. This prevents finger-closing jitter from pulling the cursor off a button before release.
   - Releasing without dragging triggers `VirtualCursor.click()`, which temporarily hides the cursor element, finds the real element via `document.elementFromPoint(x, y)`, and dispatches `pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`, and `focus()`.

3. **Moving Objects (`pinch` + drag 🤏↔️)**:
   - Moving while pinched emits `drag_start` → `drag_move` → `drag_end`.
   - `VirtualCursor` keeps `buttons: 1` active across `pointermove`/`mousemove` and dispatches HTML5 `dragstart`, `dragenter`, `dragover`, `drop`, and `dragend` events on `[draggable="true"]` elements.

4. **Scrolling (`two_finger` ✌️)**:
   - Moving the first 2 fingers up/down scrolls in natural touchscreen direction (`dy * -1800`).
   - `VirtualCursor.scroll()` dispatches a `WheelEvent` at the cursor and scrolls the nearest scrollable ancestor container if its scroll offset changes, falling back to `window.scrollBy`.
