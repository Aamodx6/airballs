import type { GestureEvent } from "../gestures/state-machine";
import { VirtualCursor } from "./cursor";

interface TrackerMessage {
  source?: string;
  event?: GestureEvent;
}

declare global {
  interface Window {
    __airballsContentInitialized?: boolean;
  }
}

const cursor = new VirtualCursor();
let toastEl: HTMLDivElement | null = null;
let toastTimer: number | null = null;

console.log("[Airballs content] loaded on", window.location.href);

function showToast(text: string): void {
  if (!toastEl) {
    toastEl = document.createElement("div");
    toastEl.id = "airballs-toast";
    Object.assign(toastEl.style, {
      position: "fixed",
      bottom: "20px",
      right: "20px",
      padding: "8px 12px",
      borderRadius: "8px",
      background: "rgba(15, 23, 42, 0.9)",
      color: "#f8fafc",
      fontSize: "12px",
      fontFamily: "system-ui, -apple-system, sans-serif",
      zIndex: "2147483647",
      pointerEvents: "none",
      boxShadow: "0 4px 12px rgba(0, 0, 0, 0.25)",
      transition: "opacity 150ms ease",
      opacity: "0",
    });
    document.documentElement.appendChild(toastEl);
  }

  toastEl.textContent = text;
  toastEl.style.opacity = "1";

  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    if (toastEl) toastEl.style.opacity = "0";
  }, 1400);
}

function getMediaElements(): HTMLMediaElement[] {
  return Array.from(document.querySelectorAll("video, audio")) as HTMLMediaElement[];
}

function getPlayingMedia(): HTMLMediaElement | null {
  const playing = getMediaElements().filter((el) => !el.paused && !el.ended && el.readyState > 0);
  if (playing.length === 0) return null;
  playing.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  return playing[0] ?? null;
}

function getBestPausedMedia(): HTMLMediaElement | null {
  const paused = getMediaElements().filter((el) => el.paused && el.readyState > 0);
  if (paused.length === 0) return null;
  // Prefer the largest visible video element (avoids hidden YouTube preview videos)
  paused.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  return paused[0] ?? null;
}

function toggleMediaPlayback(): void {
  const playing = getPlayingMedia();
  if (playing) {
    playing.pause();
    showToast("⏸ Airballs: Paused");
    return;
  }
  const paused = getBestPausedMedia();
  if (paused) {
    void paused.play();
    showToast("▶ Airballs: Playing");
  }
}

function pauseMediaPlayback(): void {
  const target = getPlayingMedia();
  if (!target) return;
  target.pause();
  showToast("⏸ Airballs: Paused");
}

function playMediaPlayback(): void {
  const target = getBestPausedMedia();
  if (!target) return;
  void target.play();
  showToast("▶ Airballs: Playing");
}

function handleGestureEvent(event: GestureEvent): void {
  switch (event.type) {
    case "cursor_move":
      cursor.moveNormalized(event.x, event.y);
      break;

    case "click":
      cursor.click();
      break;

    case "drag_start":
      cursor.startDrag(event.x, event.y);
      break;

    case "drag_move":
      cursor.moveDrag(event.x, event.y);
      break;

    case "drag_end":
      cursor.endDrag();
      break;

    case "scroll":
      cursor.scroll(event.dx, event.dy);
      break;

    case "media_toggle":
      toggleMediaPlayback();
      break;

    case "media_pause":
      pauseMediaPlayback();
      break;

    case "media_play":
      playMediaPlayback();
      break;

    case "hand_lost":
      cursor.setVisible(false);
      break;

    case "page_refresh":
      showToast("🔄 Airballs: Refreshing...");
      window.location.reload();
      break;

    case "tracking_paused":
      cursor.setVisible(!event.paused);
      showToast(event.paused ? "Airballs: Gestures Locked" : "Airballs: Gestures Active");
      break;

    default:
      break;
  }
}

if (!window.__airballsContentInitialized) {
  window.__airballsContentInitialized = true;

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "hand-stream") return;
    port.onMessage.addListener((message: TrackerMessage) => {
      if (message?.source !== "airballs-tracker" || !message.event) return;
      handleGestureEvent(message.event);
    });
  });

  chrome.runtime.onMessage.addListener((message: TrackerMessage) => {
    if (message?.source !== "airballs-tracker" || !message.event) return;
    handleGestureEvent(message.event);
  });
}