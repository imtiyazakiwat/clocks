import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { STORAGE_KEYS } from "@/config/constants";
import { safeLocalStorage } from "@/lib/storage/helper";

/** Whether clicks on empty parts of the window go to the apps underneath. On by default. */
export const isClickThroughEnabled = () =>
  safeLocalStorage.getItem(STORAGE_KEYS.CLICK_THROUGH) !== "off";

export const setClickThroughEnabled = (enabled: boolean) => {
  safeLocalStorage.setItem(STORAGE_KEYS.CLICK_THROUGH, enabled ? "on" : "off");
};

/** Setting state for the toggle, kept in sync across windows. */
export const useClickThroughSetting = () => {
  const [enabled, setEnabled] = useState(isClickThroughEnabled);

  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.CLICK_THROUGH) setEnabled(isClickThroughEnabled());
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const update = (next: boolean) => {
    setClickThroughEnabled(next);
    setEnabled(next);
  };

  return { enabled, setEnabled: update };
};

/**
 * Elements that should take clicks. Everything else in the main window is
 * empty transparent space, and clicks there go to the apps underneath (see
 * src-tauri/src/click_through.rs).
 */
const INTERACTIVE_SELECTOR = [
  // The bar, the shared screen panel, and other cards.
  '[data-slot="card"]',
  // Open popovers, dropdowns and selects (portalled to <body>).
  "[data-radix-popper-content-wrapper]",
  '[role="dialog"]',
  "[data-click-target]",
].join(",");

const REFRESH_EVENT = "clocks:refresh-hit-regions";

/**
 * Re-measures the clickable regions. Call after UI that is not a direct child
 * of <body> appears or disappears (the shared screen panel), since only
 * body-level mounts and window resizes are detected automatically, and the
 * native resize can land before React has rendered the new layout.
 */
export const refreshHitRegions = () => {
  window.dispatchEvent(new Event(REFRESH_EVENT));
};

interface HitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const collectRegions = (): HitRect[] => {
  const regions: HitRect[] = [];
  document.querySelectorAll(INTERACTIVE_SELECTOR).forEach((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      regions.push({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      });
    }
  });
  return regions;
};

const sameRegions = (a: HitRect[], b: HitRect[]) =>
  a.length === b.length &&
  a.every(
    (r, i) =>
      Math.round(r.x) === Math.round(b[i].x) &&
      Math.round(r.y) === Math.round(b[i].y) &&
      Math.round(r.width) === Math.round(b[i].width) &&
      Math.round(r.height) === Math.round(b[i].height)
  );

/**
 * Reports the visible UI's rectangles to Rust whenever they change, so the
 * transparent rest of the window lets clicks through. Mount once, in the
 * main window.
 */
export const useClickThrough = () => {
  // Apply the setting at startup and whenever it changes (the toggle lives
  // in the dashboard, a different window, so this follows storage events).
  useEffect(() => {
    const apply = () => {
      invoke("set_click_through_enabled", {
        enabled: isClickThroughEnabled(),
      }).catch((error) => {
        console.error("Failed to apply click-through setting:", error);
      });
    };
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.CLICK_THROUGH) apply();
    };
    apply();
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  useEffect(() => {
    let last: HitRect[] | null = null;
    let frame = 0;

    const report = () => {
      frame = 0;
      const regions = collectRegions();
      if (last && sameRegions(last, regions)) return;
      last = regions;
      invoke("update_hit_regions", { regions }).catch((error) => {
        console.error("Failed to update click-through regions:", error);
      });
    };

    // At most one measurement per frame, however many changes arrive.
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(report);
    };

    const resizeObserver = new ResizeObserver(schedule);
    const observeAll = () => {
      resizeObserver.disconnect();
      resizeObserver.observe(document.body);
      document
        .querySelectorAll(INTERACTIVE_SELECTOR)
        .forEach((element) => resizeObserver.observe(element));
    };

    // Popovers mount and unmount as direct children of <body>. Watch only
    // those, not the whole tree: streamed text inserts nodes on every token.
    // Cards shown later (the shared screen panel) resize the native window
    // when they open, which the "resize" listener below catches.
    const mutationObserver = new MutationObserver(() => {
      observeAll();
      schedule();
    });
    mutationObserver.observe(document.body, { childList: true });

    const handleWindowResize = () => {
      observeAll();
      schedule();
    };

    window.addEventListener("resize", handleWindowResize);
    window.addEventListener(REFRESH_EVENT, handleWindowResize);
    observeAll();
    schedule();

    return () => {
      if (frame) cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", handleWindowResize);
      window.removeEventListener(REFRESH_EVENT, handleWindowResize);
    };
  }, []);
};
