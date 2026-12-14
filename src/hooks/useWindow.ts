import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useCallback, useEffect } from "react";
import { applyWindowSize } from "@/lib/mobile-share/window-size";

// Helper function to check if any popover is open in the DOM
const isAnyPopoverOpen = (): boolean => {
  const popoverContents = document.querySelectorAll(
    "[data-radix-popper-content-wrapper]"
  );
  return popoverContents.length > 0;
};

// Several components use this hook; applyWindowSize skips the native resize
// when the size has not changed.
let pendingCollapse = 0;

/** Collapses the window once no popover is left open (checked next frame,
 *  after Radix has removed the closing popover from the DOM). */
const collapseWhenPopoversClosed = () => {
  if (pendingCollapse) return;
  pendingCollapse = requestAnimationFrame(() => {
    pendingCollapse = 0;
    if (!isAnyPopoverOpen()) {
      void applyWindowSize(false);
    }
  });
};

export const useWindowResize = () => {
  const resizeWindow = useCallback(async (expanded: boolean) => {
    if (expanded) {
      await applyWindowSize(true);
    } else {
      collapseWhenPopoversClosed();
    }
  }, []);

  // After a drag, the window may need its size re-applied.
  useEffect(() => {
    let isDragging = false;

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('[data-tauri-drag-region="true"]')) {
        isDragging = true;
      }
    };

    const handleMouseUp = () => {
      if (isDragging) {
        isDragging = false;
        setTimeout(collapseWhenPopoversClosed, 100);
      }
    };

    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, []);

  return { resizeWindow };
};

interface UseWindowFocusOptions {
  onFocusLost?: () => void;
  onFocusGained?: () => void;
}

export const useWindowFocus = ({
  onFocusLost,
  onFocusGained,
}: UseWindowFocusOptions = {}) => {
  const handleFocusChange = useCallback(
    async (focused: boolean) => {
      if (focused && onFocusGained) {
        onFocusGained();
      } else if (!focused && onFocusLost) {
        onFocusLost();
      }
    },
    [onFocusLost, onFocusGained]
  );

  useEffect(() => {
    // Keep the promise so cleanup removes the listener even if it runs
    // before registration finished.
    const pending = getCurrentWebviewWindow()
      .onFocusChanged(({ payload: focused }) => {
        handleFocusChange(focused);
      })
      .catch((error) => {
        console.error("Failed to setup focus listener:", error);
        return null;
      });

    return () => {
      pending.then((unlisten) => unlisten?.());
    };
  }, [handleFocusChange]);
};
