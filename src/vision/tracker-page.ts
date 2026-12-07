import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";
import { analyzeHandLandmarks, type LandmarkPoint, type PointDirection } from "../gestures/landmarks";
import { CoordinateSmoother } from "../gestures/smoothing";
import { GestureStateMachine, type GestureEvent, type HandPose } from "../gestures/state-machine";

const TARGET_INTERVAL_MS = 55; // ~18 FPS paced loop for smooth, low-lag tracking
const MAX_STORED_LOGS = 100;
const STORAGE_KEY = "airballs_event_logs";

// Suppress harmless MediaPipe C++ WASM stderr warnings from polluting extension Errors
const origWarn = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  const first = typeof args[0] === "string" ? args[0] : "";
  if (
    first.includes("gl_context.cc") ||
    first.includes("inference_feedback_manager.cc") ||
    first.includes("landmark_projection_calculator.cc")
  ) {
    return;
  }
  origWarn(...args);
};

interface TriggerPoints {
  wrist: LandmarkPoint | undefined;
  thumbTip: LandmarkPoint | undefined;
  indexMcp: LandmarkPoint | undefined;
  indexTip: LandmarkPoint | undefined;
  middleMcp: LandmarkPoint | undefined;
}

interface InteractionLogEntry {
  time: string;
  pose: HandPose | "none";
  event: string;
  x: number;
  y: number;
  pinchRatio: number;
  pointDirection: PointDirection;
  triggerPoints?: TriggerPoints;
}

const videoEl = document.getElementById("webcam") as HTMLVideoElement;
const canvasEl = document.getElementById("overlay-canvas") as HTMLCanvasElement;
const previewWrapEl = document.getElementById("preview-wrap") as HTMLDivElement;
const statusBadgeEl = document.getElementById("status-badge") as HTMLSpanElement;
const poseReadoutEl = document.getElementById("pose-readout") as HTMLElement;
const fpsReadoutEl = document.getElementById("fps-readout") as HTMLSpanElement;
const dirReadoutEl = document.getElementById("dir-readout") as HTMLElement;
const pinchReadoutEl = document.getElementById("pinch-readout") as HTMLElement;
const xReadoutEl = document.getElementById("x-readout") as HTMLElement;
const yReadoutEl = document.getElementById("y-readout") as HTMLElement;
const logListEl = document.getElementById("log-list") as HTMLDivElement;
const copyLogsBtn = document.getElementById("copy-logs-btn") as HTMLButtonElement;
const clearLogsBtn = document.getElementById("clear-logs-btn") as HTMLButtonElement;
const toggleCameraBtn = document.getElementById("toggle-camera-btn") as HTMLButtonElement;
const togglePreviewBtn = document.getElementById("toggle-preview-btn") as HTMLButtonElement;

const ctx = canvasEl.getContext("2d");
const smoother = new CoordinateSmoother({ alpha: 0.45 });
const stateMachine = new GestureStateMachine();

let handLandmarker: HandLandmarker | null = null;
let stream: MediaStream | null = null;
let tickerWorker: Worker | null = null;
let fallbackTimerId: number | null = null;
let running = false;
let showPreview = false;
let lastDetectTime = 0;
let lastVideoTime = -1;
let fpsFrames = 0;
let fpsWindowStart = performance.now();
let handPresent = false;
let missedFrames = 0;
const HAND_LOST_FRAMES = 5;

let lastLoggedPose: HandPose | "none" = "none";
let lastScrollLogAt = 0;
let lastStorageFlushAt = 0;
let interactionLogs: InteractionLogEntry[] = [];

// Cached active web tab IDs to avoid chrome.tabs.query() on every frame
let cachedActiveWebTabIds: number[] = [];
const injectedTabs = new Set<number>();
const tabPorts = new Map<number, chrome.runtime.Port>();

function isWebUrl(url?: string): boolean {
  return Boolean(url && (url.startsWith("http://") || url.startsWith("https://")));
}

function refreshTargetTabs(): void {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (focusedTabs) => {
    const focusedWeb = focusedTabs.filter((t) => t.id !== undefined && isWebUrl(t.url)).map((t) => t.id!);
    if (focusedWeb.length > 0) {
      cachedActiveWebTabIds = focusedWeb;
      return;
    }

    chrome.tabs.query({ active: true, windowType: "normal" }, (normalTabs) => {
      cachedActiveWebTabIds = normalTabs.filter((t) => t.id !== undefined && isWebUrl(t.url)).map((t) => t.id!);
    });
  });
}

chrome.tabs.onActivated.addListener(() => refreshTargetTabs());
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === "complete") {
    refreshTargetTabs();
  }
});
chrome.windows.onFocusChanged.addListener(() => refreshTargetTabs());
chrome.tabs.onRemoved.addListener((tabId) => {
  tabPorts.delete(tabId);
  injectedTabs.delete(tabId);
  refreshTargetTabs();
});

function renderLogEntry(entry: InteractionLogEntry): void {
  const item = document.createElement("div");
  item.className = "log-item";

  const top = document.createElement("div");
  top.className = "log-item-top";
  const label = document.createElement("span");
  label.textContent = `${entry.pose} → ${entry.event}`;
  const time = document.createElement("span");
  time.textContent = entry.time;
  top.append(label, time);

  const meta = document.createElement("div");
  meta.className = "log-item-meta";
  meta.textContent = `x:${entry.x.toFixed(2)} y:${entry.y.toFixed(2)} pinch:${entry.pinchRatio.toFixed(2)} dir:${entry.pointDirection}`;

  item.append(top, meta);
  logListEl.prepend(item);

  while (logListEl.childElementCount > MAX_STORED_LOGS) {
    logListEl.lastElementChild?.remove();
  }
}

function recordInteraction(entry: InteractionLogEntry): void {
  interactionLogs.push(entry);
  if (interactionLogs.length > MAX_STORED_LOGS) {
    interactionLogs = interactionLogs.slice(-MAX_STORED_LOGS);
  }
  renderLogEntry(entry);

  const now = performance.now();
  if (now - lastStorageFlushAt >= 1000) {
    lastStorageFlushAt = now;
    chrome.storage.local.set({ [STORAGE_KEY]: interactionLogs }).catch(() => {});
  }
}

// Restore persisted logs on popup load
chrome.storage.local
  .get(STORAGE_KEY)
  .then((res) => {
    const saved = res[STORAGE_KEY];
    if (Array.isArray(saved)) {
      interactionLogs = saved.slice(-MAX_STORED_LOGS) as InteractionLogEntry[];
      for (const entry of interactionLogs) {
        renderLogEntry(entry);
      }
    }
  })
  .catch(() => {});

function roundPoint(pt: LandmarkPoint | undefined): LandmarkPoint | undefined {
  if (!pt) return undefined;
  return {
    x: Number(pt.x.toFixed(4)),
    y: Number(pt.y.toFixed(4)),
    z: pt.z !== undefined ? Number(pt.z.toFixed(4)) : 0,
  };
}

function startBackgroundTicker(onTick: () => void): void {
  stopBackgroundTicker();
  try {
    const code = `
      let timer = null;
      self.onmessage = (e) => {
        if (e.data === "next") {
          clearTimeout(timer);
          timer = setTimeout(() => postMessage(0), ${TARGET_INTERVAL_MS});
        }
      };
    `;
    const blob = new Blob([code], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    tickerWorker = new Worker(url);
    URL.revokeObjectURL(url);
    tickerWorker.onmessage = () => {
      if (!running) return;
      onTick();
      tickerWorker?.postMessage("next");
    };
    tickerWorker.postMessage("next");
  } catch {
    const tick = () => {
      if (!running) return;
      onTick();
      fallbackTimerId = window.setTimeout(tick, TARGET_INTERVAL_MS);
    };
    fallbackTimerId = window.setTimeout(tick, TARGET_INTERVAL_MS);
  }
}

function stopBackgroundTicker(): void {
  if (tickerWorker) {
    tickerWorker.terminate();
    tickerWorker = null;
  }
  if (fallbackTimerId !== null) {
    window.clearTimeout(fallbackTimerId);
    fallbackTimerId = null;
  }
}

async function initLandmarker(): Promise<HandLandmarker> {
  if (handLandmarker) return handLandmarker;

  const wasmUrl = chrome.runtime.getURL("wasm");
  const modelUrl = chrome.runtime.getURL("models/hand_landmarker.task");

  const vision = await FilesetResolver.forVisionTasks(wasmUrl);

  const createWithDelegate = (delegate: "GPU" | "CPU") =>
    HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: modelUrl,
        delegate,
      },
      runningMode: "VIDEO",
      numHands: 1,
      minHandDetectionConfidence: 0.45,
      minHandPresenceConfidence: 0.45,
      minTrackingConfidence: 0.4,
    });

  try {
    handLandmarker = await createWithDelegate("GPU");
  } catch {
    handLandmarker = await createWithDelegate("CPU");
  }

  return handLandmarker;
}

async function startTracking(): Promise<void> {
  if (running) return;

  statusBadgeEl.textContent = "Starting...";
  const landmarker = await initLandmarker();

  stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 30 }, facingMode: "user" },
    audio: false,
  });

  videoEl.srcObject = stream;
  await videoEl.play();

  running = true;
  lastVideoTime = -1;
  smoother.reset();
  refreshTargetTabs();
  toggleCameraBtn.textContent = "Stop Tracking";
  statusBadgeEl.textContent = "Tracking";
  statusBadgeEl.classList.add("active");

  // Pre-inject content.js into all currently open http/https tabs so cursor works immediately on every tab
  chrome.tabs.query({}, (allTabs) => {
    for (const tab of allTabs) {
      const tabId = tab.id;
      if (tabId !== undefined && isWebUrl(tab.url) && !injectedTabs.has(tabId)) {
        injectedTabs.add(tabId);
        chrome.scripting
          .executeScript({ target: { tabId }, files: ["content.js"] })
          .catch(() => {
            injectedTabs.delete(tabId);
          });
      }
    }
  });

  const tick = () => {
    if (!running) return;

    const now = performance.now();
    if (now - lastDetectTime < TARGET_INTERVAL_MS - 5) return;
    if (videoEl.readyState < 2 || videoEl.currentTime === lastVideoTime) return;

    lastDetectTime = now;
    lastVideoTime = videoEl.currentTime;

    const results = landmarker.detectForVideo(videoEl, now);
    const primaryHand = results.landmarks?.[0];

    if (!primaryHand) {
      missedFrames += 1;
      if (missedFrames >= HAND_LOST_FRAMES) {
        smoother.reset();
        stateMachine.reset();
        poseReadoutEl.textContent = "none";
        dirReadoutEl.textContent = "neutral";
        if (showPreview && ctx) {
          ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
        }
        if (handPresent) {
          handPresent = false;
          lastLoggedPose = "none";
          dispatchGestureEvent({ type: "hand_lost" });
          recordInteraction({
            time: new Date().toLocaleTimeString(),
            pose: "none",
            event: "hand_lost",
            x: Number(xReadoutEl.textContent || 0.5),
            y: Number(yReadoutEl.textContent || 0.5),
            pinchRatio: 1,
            pointDirection: "neutral",
          });
        }
      }
      return;
    }

    missedFrames = 0;
    handPresent = true;
    const analysis = analyzeHandLandmarks(primaryHand);
    const { x, y } = smoother.mapAndSmooth(analysis.rawX, analysis.rawY);

    poseReadoutEl.textContent = analysis.pose;
    dirReadoutEl.textContent = analysis.pointDirection;
    pinchReadoutEl.textContent = analysis.pinchRatio.toFixed(2);
    xReadoutEl.textContent = x.toFixed(2);
    yReadoutEl.textContent = y.toFixed(2);

    const events = stateMachine.update({
      pose: analysis.pose,
      x,
      y,
      timestampMs: now,
      pinchRatio: analysis.pinchRatio,
      pointDirection: analysis.pointDirection,
    });

    const triggerPoints: TriggerPoints = {
      wrist: roundPoint(primaryHand[0]),
      thumbTip: roundPoint(primaryHand[4]),
      indexMcp: roundPoint(primaryHand[5]),
      indexTip: roundPoint(primaryHand[8]),
      middleMcp: roundPoint(primaryHand[9]),
    };

    if (analysis.pose !== lastLoggedPose && events.some((e) => e.type !== "cursor_move")) {
      lastLoggedPose = analysis.pose;
      recordInteraction({
        time: new Date().toLocaleTimeString(),
        pose: analysis.pose,
        event: "pose_change",
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        pinchRatio: Number(analysis.pinchRatio.toFixed(3)),
        pointDirection: analysis.pointDirection,
        triggerPoints,
      });
    }

    for (const event of events) {
      if (event.type === "tracking_paused") {
        statusBadgeEl.textContent = event.paused ? "Paused" : "Tracking";
        statusBadgeEl.classList.toggle("active", !event.paused);
      } else if (event.type === "page_refresh") {
        statusBadgeEl.textContent = "Refreshing...";
        window.setTimeout(() => {
          if (running) statusBadgeEl.textContent = "Tracking";
        }, 800);
      }

      if (
        event.type !== "cursor_move" &&
        (event.type !== "scroll" || now - lastScrollLogAt >= 1000)
      ) {
        if (event.type === "scroll") lastScrollLogAt = now;
        recordInteraction({
          time: new Date().toLocaleTimeString(),
          pose: analysis.pose,
          event: event.type,
          x: Number(x.toFixed(4)),
          y: Number(y.toFixed(4)),
          pinchRatio: Number(analysis.pinchRatio.toFixed(3)),
          pointDirection: analysis.pointDirection,
          triggerPoints,
        });
      }

      dispatchGestureEvent(event);
    }

    if (showPreview && ctx) {
      drawLandmarks(primaryHand);
    }

    updateFps(now);
  };

  startBackgroundTicker(tick);
}

function stopTracking(): void {
  running = false;
  stopBackgroundTicker();
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  videoEl.srcObject = null;
  smoother.reset();
  stateMachine.reset();

  toggleCameraBtn.textContent = "Start Tracking";
  statusBadgeEl.textContent = "Idle";
  statusBadgeEl.classList.remove("active");
  poseReadoutEl.textContent = "none";
  fpsReadoutEl.textContent = "0 FPS";
}

function drawLandmarks(landmarks: Array<{ x: number; y: number }>): void {
  if (!ctx) return;
  ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
  ctx.fillStyle = "#38bdf8";

  for (const pt of landmarks) {
    ctx.beginPath();
    ctx.arc(pt.x * canvasEl.width, pt.y * canvasEl.height, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

function updateFps(now: number): void {
  fpsFrames += 1;
  const elapsed = now - fpsWindowStart;
  if (elapsed >= 1000) {
    const fps = Math.round((fpsFrames * 1000) / elapsed);
    fpsReadoutEl.textContent = `${fps} FPS`;
    fpsFrames = 0;
    fpsWindowStart = now;
  }
}

function getOrOpenPort(tabId: number): chrome.runtime.Port | null {
  const existing = tabPorts.get(tabId);
  if (existing) return existing;

  try {
    const port = chrome.tabs.connect(tabId, { name: "hand-stream" });
    port.onDisconnect.addListener(() => {
      tabPorts.delete(tabId);
    });
    tabPorts.set(tabId, port);
    return port;
  } catch {
    return null;
  }
}

function dispatchGestureEvent(event: GestureEvent): void {
  // Route tab/browser actions through background service worker, and page actions to cached active tab(s)
  if (event.type === "tab_swipe" || event.type === "tab_overview_toggle") {
    chrome.runtime.sendMessage({ source: "airballs-tracker", event }).catch(() => {});
    return;
  }

  if (cachedActiveWebTabIds.length === 0) {
    refreshTargetTabs();
    return;
  }

  if (event.type === "cursor_move" || event.type === "hand_lost") {
    for (const tabId of cachedActiveWebTabIds) {
      sendToTab(tabId, event);
    }
    return;
  }

  const primaryTabId = cachedActiveWebTabIds[0];
  if (primaryTabId !== undefined) {
    sendToTab(primaryTabId, event);
  }
}

function sendToTab(tabId: number, event: GestureEvent): void {
  if (event.type === "page_refresh") {
    tabPorts.delete(tabId);
    chrome.tabs.reload(tabId).catch(() => {});
    return;
  }

  const port = getOrOpenPort(tabId);
  if (port) {
    try {
      port.postMessage({ source: "airballs-tracker", event });
      return;
    } catch {
      tabPorts.delete(tabId);
    }
  }

  chrome.tabs.sendMessage(tabId, { source: "airballs-tracker", event }).catch(() => {
    if (injectedTabs.has(tabId)) return;
    injectedTabs.add(tabId);
    chrome.scripting
      .executeScript({
        target: { tabId },
        files: ["content.js"],
      })
      .catch(() => {
        injectedTabs.delete(tabId);
      });
  });
}

toggleCameraBtn.addEventListener("click", async () => {
  if (running) {
    stopTracking();
    return;
  }
  try {
    await startTracking();
  } catch (err) {
    console.error("Airballs start failed:", err);
    statusBadgeEl.textContent = err instanceof Error ? err.message : "Camera/Model Error";
  }
});

togglePreviewBtn.addEventListener("click", () => {
  showPreview = !showPreview;
  previewWrapEl.classList.toggle("visible", showPreview);
  togglePreviewBtn.textContent = showPreview ? "Hide Feed" : "Show Feed";
});

copyLogsBtn.addEventListener("click", () => {
  const text = JSON.stringify(interactionLogs, null, 2);
  void navigator.clipboard.writeText(text).then(() => {
    copyLogsBtn.textContent = "Copied!";
    window.setTimeout(() => {
      copyLogsBtn.textContent = "Copy JSON";
    }, 1000);
  });
});

clearLogsBtn.addEventListener("click", () => {
  interactionLogs = [];
  logListEl.replaceChildren();
  chrome.storage.local.remove(STORAGE_KEY).catch(() => {});
});
