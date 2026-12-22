/**
 * Window sizing for the shared screen panel.
 *
 * The main window is a 600px bar that grows to 600px tall when a popover opens
 * (see useWindowResize). When the panel is open, the window also grows to the
 * right by the panel's size, which the user can drag to resize. This module is
 * the single source of truth for that, so every resize call keeps the panel
 * visible. Popovers stay inside the bar's column while the panel is open (see
 * POPOVER_BOUNDARY_ID and global.css), so they never cover the panel.
 */
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { safeLocalStorage } from "@/lib/storage/helper";

export const BAR_WIDTH = 600;
const BAR_HEIGHT = 54;
const EXPANDED_HEIGHT = 600;
/** Space between the bar and the panel. */
export const PANEL_GAP = 8;
/** Element that popovers use as their collision boundary while the panel is open. */
export const POPOVER_BOUNDARY_ID = "clocks-popover-boundary";

const STORAGE_KEY = "mobile_share_panel_size";
const MIN_SIZE = { width: 240, height: 220 };

export type MobilePanelLayout = "portrait" | "landscape";
export interface PanelSize {
  width: number;
  height: number;
}

const DEFAULT_SIZES: Record<MobilePanelLayout, PanelSize> = {
  /** Phone screens. */
  portrait: { width: 332, height: 600 },
  /** Computer screens: fits a 16:9 picture plus the panel header. */
  landscape: { width: 692, height: 440 },
};

const loadSizes = (): Record<MobilePanelLayout, PanelSize> => {
  try {
    const saved = JSON.parse(safeLocalStorage.getItem(STORAGE_KEY) ?? "{}");
    return { ...DEFAULT_SIZES, ...saved };
  } catch {
    return { ...DEFAULT_SIZES };
  }
};

let panelOpen = false;
/** Screen-only view: the bar is hidden and the window is just the panel. */
let screenOnly = false;
let layout: MobilePanelLayout = "portrait";
let sizes = loadSizes();
let snapshot: PanelSize = sizes[layout];
const listeners = new Set<() => void>();

const notify = () => {
  snapshot = sizes[layout];
  listeners.forEach((l) => l());
};

/** Largest panel that still fits on the current screen next to the bar. */
const maxSize = (): PanelSize => ({
  width: Math.max(
    MIN_SIZE.width,
    window.screen.availWidth - (screenOnly ? 0 : BAR_WIDTH + PANEL_GAP)
  ),
  height: Math.max(MIN_SIZE.height, window.screen.availHeight - 80),
});

const clampSize = ({ width, height }: PanelSize): PanelSize => {
  const max = maxSize();
  return {
    width: Math.round(Math.min(Math.max(width, MIN_SIZE.width), max.width)),
    height: Math.round(
      Math.min(Math.max(height, MIN_SIZE.height), max.height)
    ),
  };
};

export const isMobilePanelOpen = () => panelOpen;

export const subscribePanelSize = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getPanelSize = (): PanelSize => snapshot;

export const getWindowSize = (expanded: boolean) => {
  const height = expanded ? EXPANDED_HEIGHT : BAR_HEIGHT;
  if (!panelOpen) return { width: BAR_WIDTH, height };
  const panel = clampSize(sizes[layout]);
  if (screenOnly) return { width: panel.width, height: panel.height };
  return {
    width: BAR_WIDTH + PANEL_GAP + panel.width,
    height: Math.max(height, panel.height),
  };
};

// The last size sent to the native window, shared by every caller (popovers
// in useWindowResize and the panel here), so unchanged sizes are skipped.
let lastApplied: PanelSize | null = null;

/** Resizes the window to `getWindowSize(expanded)` unless it is already that size. */
export const applyWindowSize = async (expanded: boolean) => {
  const { width, height } = getWindowSize(expanded);
  if (lastApplied?.width === width && lastApplied?.height === height) {
    return;
  }
  lastApplied = { width, height };
  try {
    await invoke("set_window_height", {
      window: getCurrentWebviewWindow(),
      height,
      width,
    });
  } catch (error) {
    lastApplied = null;
    console.error("Failed to resize window:", error);
  }
};

let pendingApply = false;

/** Resizes the window, coalescing calls made within one animation frame. */
const applySize = () =>
  new Promise<void>((resolve) => {
    if (pendingApply) return resolve();
    pendingApply = true;
    requestAnimationFrame(async () => {
      pendingApply = false;
      await applyWindowSize(false);
      resolve();
    });
  });

/** Opens or closes the panel. With `onlyScreen`, the window shrinks to just the panel. */
export const setMobilePanelOpen = async (open: boolean, onlyScreen = false) => {
  panelOpen = open;
  screenOnly = open && onlyScreen;
  document.documentElement.dataset.sharedPanel = open ? "open" : "closed";
  document.documentElement.dataset.screenOnly = screenOnly ? "true" : "false";
  notify();
  await applySize();
};

/** Picks the panel size for portrait (phone) or landscape (computer) screens. */
export const setMobilePanelLayout = async (next: MobilePanelLayout) => {
  if (next === layout) return;
  layout = next;
  notify();
  if (panelOpen) await applySize();
};

/** Called while dragging a resize handle. Sizes are remembered per layout. */
export const setPanelSize = (size: PanelSize, persist: boolean) => {
  sizes = { ...sizes, [layout]: clampSize(size) };
  notify();
  if (persist) safeLocalStorage.setItem(STORAGE_KEY, JSON.stringify(sizes));
  if (panelOpen) void applySize();
};

export const resetPanelSize = () =>
  setPanelSize(DEFAULT_SIZES[layout], true);
