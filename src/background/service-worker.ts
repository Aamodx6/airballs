import type { GestureEvent } from "../gestures/state-machine";

interface TrackerMessage {
  source?: string;
  event?: GestureEvent;
  request?: "get_tabs";
}

// Open tracker-page.html in a dedicated popup window when the toolbar icon is clicked
chrome.action.onClicked.addListener(async () => {
  const trackerUrl = chrome.runtime.getURL("src/vision/tracker-page.html");
  const existing = await chrome.tabs.query({ url: trackerUrl });
  const existingTab = existing[0];

  if (existingTab?.id !== undefined) {
    if (existingTab.windowId !== undefined) {
      await chrome.windows.update(existingTab.windowId, { focused: true });
    }
    await chrome.tabs.update(existingTab.id, { active: true });
    return;
  }

  await chrome.windows.create({
    url: trackerUrl,
    type: "popup",
    width: 620,
    height: 460,
  });
});

async function getTargetNormalWindowId(): Promise<number | undefined> {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (win.id !== undefined) return win.id;
  } catch {
    // Ignore if no normal window is available
  }
  const normalWindows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  return normalWindows.find((w) => w.focused)?.id ?? normalWindows[0]?.id;
}

async function switchTab(direction: "prev" | "next"): Promise<void> {
  const windowId = await getTargetNormalWindowId();
  const tabs = await chrome.tabs.query(windowId !== undefined ? { windowId } : { currentWindow: true });
  if (tabs.length < 2) return;

  const activeIndex = tabs.findIndex((t) => t.active);
  if (activeIndex === -1) return;

  const offset = direction === "next" ? 1 : -1;
  const nextIndex = (activeIndex + offset + tabs.length) % tabs.length;
  const targetTab = tabs[nextIndex];

  if (targetTab?.id !== undefined) {
    await chrome.tabs.update(targetTab.id, { active: true });
  }
}

async function getCurrentWindowTabs() {
  const windowId = await getTargetNormalWindowId();
  const tabs = await chrome.tabs.query(windowId !== undefined ? { windowId } : { currentWindow: true });
  return tabs.map((tab) => ({
    id: tab.id,
    title: tab.title ?? "Untitled Tab",
    url: tab.url ?? "",
    active: Boolean(tab.active),
    favIconUrl: tab.favIconUrl ?? "",
  }));
}

chrome.runtime.onMessage.addListener((message: TrackerMessage, _sender, sendResponse) => {
  if (message?.source !== "airballs-tracker") return;

  if (message.request === "get_tabs") {
    void getCurrentWindowTabs().then((tabs) => sendResponse({ tabs }));
    return true; // Keep message channel open for async response
  }

  const event = message.event;
  if (!event) return;

  if (event.type === "tab_swipe") {
    void switchTab(event.direction);
  }
});