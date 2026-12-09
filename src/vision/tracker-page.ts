import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";
import { analyzeHandLandmarks, type LandmarkPoint, type PointDirection } from "../gestures/landmarks";
import { CoordinateSmoother } from "../gestures/smoothing";
import { GestureStateMachine, type GestureEvent, type HandPose } from "../gestures/state-machine";

const TARGET_INTERVAL_MS = 16; // ~60Hz poll so every new 30 FPS camera frame is processed immediately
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
const smoother = new CoordinateSmoother();
const stateMachine = new GestureStateMachine();

let handLandmarker: HandLandmarker | null = null;
let stream: MediaStream | null = null;
let tickerWorker: Worker | null = null;
let fallbackTimerId: number | null = null;
let running = false;
let starting = false;
let showPreview = false;
let lastVideoTime = -1;
let lastDetectTs = 0;
let lastTelemetryUpdateAt = 0;
let lastSentCursorX = -1;
let lastSentCursorY = -1;
let fpsFrames = 0;
let fpsWindowStart = performance.now();
let handPresent = false;
let missedFrames = 0;
const HAND_LOST_FRAMES = 5;

let lastLoggedPose: HandPose | "none" = "none";
let lastScrollLogAt = 0;
let lastStorageFlushAt = 0;
let interactionLogs: InteractionLogEntry[] = [];

// Cached active web tab ID in the last-focused normal browser window
let cachedActiveWebTabId: number | null = null;
let selfWindowId: number | null = null;
let focusDebounceTimer: number | null = null;
const pendingInjections = new Set<number>();
const tabPorts = new Map<number, chrome.runtime.Port>();

chrome.windows.getCurrent((win) => {
  selfWindowId = win.id ?? null;
});

function isWebUrl(url?: string): boolean {
  return Boolean(url && (url.startsWith("http://") || url.startsWith("https://")));
}

function setActiveWebTab(nextTabId: number | null): void {
  if (cachedActiveWebTabId !== null && cachedActiveWebTabId !== nextTabId) {
    sendToTab(cachedActiveWebTabId, { type: "hand_lost" });
  }
  cachedActiveWebTabId = nextTabId;
}

function refreshTargetTabs(): void {
  chrome.windows.getLastFocused({ windowTypes: ["normal"], populate: true }, (win) => {
    const activeTab = win?.tabs?.find((t) => t.active && t.id !== undefined && isWebUrl(t.url));
    if (activeTab?.id !== undefined) {
      setActiveWebTab(activeTab.id);
      return;
    }

    chrome.tabs.query({ active: true, windowType: "normal" }, (normalTabs) => {
      const fallback = normalTabs.find((t) => t.id !== undefined && isWebUrl(t.url));
      setActiveWebTab(fallback?.id ?? null);
    });
  });
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  chrome.windows.get(activeInfo.windowId, (win) => {
    if (chrome.runtime.lastError || win?.type !== "normal") {
      refreshTargetTabs();
      return;
    }
    chrome.tabs.get(activeInfo.tabId, (tab) => {
      if (!chrome.runtime.lastError && tab?.id !== undefined && isWebUrl(tab.url)) {
        setActiveWebTab(tab.id);
      } else {
        refreshTargetTabs();
      }
    });
  });
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" || changeInfo.url) {
    tabPorts.delete(tabId);
    pendingInjections.delete(tabId);
    injectionAttemptedAt.delete(tabId);
  }
  if (changeInfo.url || changeInfo.status === "complete") {
    injectionAttemptedAt.delete(tabId);
    refreshTargetTabs();
  }
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === selfWindowId) return;
  if (focusDebounceTimer !== null) {
    window.clearTimeout(focusDebounceTimer);
    focusDebounceTimer = null;
  }
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    focusDebounceTimer = window.setTimeout(() => {
      focusDebounceTimer = null;
      refreshTargetTabs();
    }, 120);
    return;
  }
  refreshTargetTabs();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  tabPorts.delete(tabId);
  pendingInjections.delete(tabId);
  if (cachedActiveWebTabId === tabId) {
    cachedActiveWebTabId = null;
  }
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
  if (running || starting) return;
  starting = true;

  try {
    statusBadgeEl.textContent = "Starting...";
    const landmarker = await initLandmarker();

    const mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 }, facingMode: "user" },
      audio: false,
    });
    stream = mediaStream;

    const videoTrack = mediaStream.getVideoTracks()[0];
    videoTrack?.addEventListener("ended", () => {
      if (running) {
        stopTracking();
        statusBadgeEl.textContent = "Camera Lost";
      }
    });

    videoEl.srcObject = mediaStream;
    await videoEl.play();

    running = true;
    lastVideoTime = -1;
    lastDetectTs = 0;
    lastSentCursorX = -1;
    lastSentCursorY = -1;
    smoother.reset();
    refreshTargetTabs();
    toggleCameraBtn.textContent = "Stop Tracking";
    statusBadgeEl.textContent = "Tracking";
    statusBadgeEl.classList.add("active");

    // Pre-inject content.js into all currently open http/https tabs so cursor works immediately on every tab
    chrome.tabs.query({}, (allTabs) => {
      for (const tab of allTabs) {
        const tabId = tab.id;
        if (tabId !== undefined && isWebUrl(tab.url) && !pendingInjections.has(tabId)) {
          pendingInjections.add(tabId);
          chrome.scripting
            .executeScript({ target: { tabId }, files: ["content.js"] })
            .catch(() => {})
            .finally(() => {
              pendingInjections.delete(tabId);
            });
        }
      }
    });

    const processFrame = (frameSource: TexImageSource, rawNow: number) => {
      const now = Math.max(rawNow, lastDetectTs + 0.01);
      lastDetectTs = now;

      const results = landmarker.detectForVideo(frameSource, now);
      const primaryHand = results.landmarks?.[0];

      if (!primaryHand) {
        missedFrames += 1;
        if (missedFrames >= HAND_LOST_FRAMES) {
          smoother.reset();
          stateMachine.reset();
          lastSentCursorX = -1;
          lastSentCursorY = -1;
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
      const { x, y } = smoother.mapAndSmooth(analysis.rawX, analysis.rawY, now);

      if (now - lastTelemetryUpdateAt >= 66 || analysis.pose !== lastLoggedPose) {
        lastTelemetryUpdateAt = now;
        poseReadoutEl.textContent = analysis.pose;
        dirReadoutEl.textContent = analysis.pointDirection;
        pinchReadoutEl.textContent = analysis.pinchRatio.toFixed(2);
        xReadoutEl.textContent = x.toFixed(2);
        yReadoutEl.textContent = y.toFixed(2);
      }

      const events = stateMachine.update({
        pose: analysis.pose,
        x,
        y,
        timestampMs: now,
        pinchRatio: analysis.pinchRatio,
        pointDirection: analysis.pointDirection,
      });

      let cachedTriggerPoints: TriggerPoints | null = null;
      const getTriggerPoints = (): TriggerPoints => {
        if (!cachedTriggerPoints) {
          cachedTriggerPoints = {
            wrist: roundPoint(primaryHand[0]),
            thumbTip: roundPoint(primaryHand[4]),
            indexMcp: roundPoint(primaryHand[5]),
            indexTip: roundPoint(primaryHand[8]),
            middleMcp: roundPoint(primaryHand[9]),
          };
        }
        return cachedTriggerPoints;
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
          triggerPoints: getTriggerPoints(),
        });
      }

      for (const event of events) {
        if (event.type === "cursor_move") {
          if (
            Math.abs(event.x - lastSentCursorX) < 0.0005 &&
            Math.abs(event.y - lastSentCursorY) < 0.0005
          ) {
            continue;
          }
          lastSentCursorX = event.x;
          lastSentCursorY = event.y;
        } else if (event.type === "tracking_paused") {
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
            triggerPoints: getTriggerPoints(),
          });
        }

        dispatchGestureEvent(event);
      }

      if (showPreview && ctx) {
        drawLandmarks(primaryHand);
      }

      updateFps(now);
    };

    let tickBusy = false;
    const tick = () => {
      if (!running || tickBusy) return;
      if (videoEl.readyState < 2 || videoEl.currentTime === lastVideoTime) return;

      tickBusy = true;
      try {
        lastVideoTime = videoEl.currentTime;
        processFrame(videoEl, performance.now());
      } catch (err) {
        console.error("Airballs frame error:", err);
      } finally {
        tickBusy = false;
      }
    };

    startBackgroundTicker(tick);
  } catch (err) {
    stopTracking();
    throw err;
  } finally {
    starting = false;
  }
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

const injectionAttemptedAt = new Map<number, number>();

function ensureContentInjected(tabId: number): void {
  const now = performance.now();
  const lastAttempt = injectionAttemptedAt.get(tabId) ?? 0;
  if (pendingInjections.has(tabId) || now - lastAttempt < 2000) return;

  pendingInjections.add(tabId);
  injectionAttemptedAt.set(tabId, now);
  chrome.scripting
    .executeScript({
      target: { tabId },
      files: ["content.js"],
    })
    .catch(() => {})
    .finally(() => {
      pendingInjections.delete(tabId);
    });
}

function getOrOpenPort(tabId: number): chrome.runtime.Port | null {
  const existing = tabPorts.get(tabId);
  if (existing) return existing;

  try {
    const port = chrome.tabs.connect(tabId, { name: "hand-stream" });
    port.onDisconnect.addListener(() => {
      tabPorts.delete(tabId);
      if (chrome.runtime.lastError && running) {
        ensureContentInjected(tabId);
      }
    });
    tabPorts.set(tabId, port);
    return port;
  } catch {
    return null;
  }
}

function dispatchGestureEvent(event: GestureEvent): void {
  // Route tab/browser actions through background service worker, and page actions to the active web tab
  if (event.type === "tab_swipe" || event.type === "tab_overview_toggle") {
    chrome.runtime.sendMessage({ source: "airballs-tracker", event }).catch(() => {});
    return;
  }

  if (cachedActiveWebTabId === null) {
    refreshTargetTabs();
    return;
  }

  sendToTab(cachedActiveWebTabId, event);
}

function sendToTab(tabId: number, event: GestureEvent): void {
  if (event.type === "page_refresh") {
    tabPorts.delete(tabId);
    pendingInjections.delete(tabId);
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
    ensureContentInjected(tabId);
  });
}

window.addEventListener("beforeunload", () => {
  stopTracking();
});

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
