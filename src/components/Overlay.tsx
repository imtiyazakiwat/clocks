import React, { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MousePointer2 } from "lucide-react";

interface SelectionCoords {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface OverlayProps {
  monitorIndex: number;
}

/** Smaller drags are treated as a click, which cancels. */
const MIN_SELECTION_PX = 10;

/**
 * Full-screen selection overlay, one window per monitor.
 *
 * Pointer moves update the DOM directly instead of React state: they fire at
 * the mouse polling rate, and a re-render per move is slow on weak machines.
 */
const Overlay: React.FC<OverlayProps> = ({ monitorIndex }) => {
  const selectionRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const finishedRef = useRef(false);

  useEffect(() => {
    const selection = selectionRef.current;
    const cursor = cursorRef.current;
    if (!selection || !cursor) return;

    let frame = 0;
    let pointer = { x: 0, y: 0 };

    const render = () => {
      frame = 0;
      cursor.style.transform = `translate3d(${pointer.x - 2}px, ${
        pointer.y - 2
      }px, 0)`;
      const start = startRef.current;
      if (!start) return;
      selection.style.left = `${Math.min(pointer.x, start.x)}px`;
      selection.style.top = `${Math.min(pointer.y, start.y)}px`;
      selection.style.width = `${Math.abs(pointer.x - start.x)}px`;
      selection.style.height = `${Math.abs(pointer.y - start.y)}px`;
    };

    const scheduleRender = () => {
      if (!frame) frame = requestAnimationFrame(render);
    };

    // Each finished capture or cancel closes every overlay in Rust, so only
    // the first call from this window matters.
    const finish = (command: () => Promise<unknown>) => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      command().catch((error) => {
        console.error("Screen capture overlay command failed:", error);
      });
    };

    const cancel = () =>
      finish(() => invoke("close_overlay_window"));

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0) {
        cancel();
        return;
      }
      if ((e.target as HTMLElement).closest("[data-overlay-cancel]")) return;
      e.preventDefault();
      startRef.current = { x: e.clientX, y: e.clientY };
      pointer = { x: e.clientX, y: e.clientY };
      selection.style.display = "block";
      selection.style.width = "0px";
      selection.style.height = "0px";
      scheduleRender();
    };

    const handlePointerMove = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      cursor.style.opacity = "1";
      scheduleRender();
    };

    const handlePointerUp = (e: PointerEvent) => {
      const start = startRef.current;
      if (!start) return;
      startRef.current = null;

      const x = Math.min(e.clientX, start.x);
      const y = Math.min(e.clientY, start.y);
      const width = Math.abs(e.clientX - start.x);
      const height = Math.abs(e.clientY - start.y);

      if (width < MIN_SELECTION_PX || height < MIN_SELECTION_PX) {
        selection.style.display = "none";
        cancel();
        return;
      }

      const scale = window.devicePixelRatio || 1;
      const coords: SelectionCoords = {
        x: Math.round(x * scale),
        y: Math.round(y * scale),
        width: Math.round(width * scale),
        height: Math.round(height * scale),
      };
      finish(() => invoke("capture_selected_area", { coords, monitorIndex }));
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    };

    const handleContextMenu = (e: MouseEvent) => e.preventDefault();

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("pointermove", handlePointerMove, {
      passive: true,
    });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("contextmenu", handleContextMenu);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("contextmenu", handleContextMenu);
    };
  }, [monitorIndex]);

  const handleCancelClick = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    invoke("close_overlay_window").catch((error) => {
      console.error("Failed to close screen capture overlay:", error);
    });
  };

  return (
    <div
      className="fixed inset-0 w-screen h-screen overflow-hidden select-none"
      style={{ cursor: "none", backgroundColor: "rgba(15, 23, 42, 0.35)" }}
    >
      {/* Instructions - Show on all monitors so users always see them */}
      <div className="fixed top-5 left-1/2 -translate-x-1/2 bg-black/80 text-white px-6 py-3 rounded-lg font-sans text-sm pointer-events-none z-[5000]">
        <div className="flex items-center gap-2">
          <span className="font-semibold">Screen Capture:</span>
          <span>
            Click and drag to select area · Press ESC or right-click to cancel
          </span>
        </div>
      </div>

      {/* Cancel Button - Show on all monitors for easy access */}
      <button
        data-overlay-cancel
        onClick={handleCancelClick}
        style={{ cursor: "none" }}
        className="fixed top-5 right-5 bg-red-500 hover:bg-red-600 text-white border-none px-5 py-2.5 rounded-lg font-sans text-sm z-[5000] font-semibold"
      >
        Cancel (ESC)
      </button>

      {/* Selection Rectangle */}
      <div
        ref={selectionRef}
        className="absolute border-2 border-primary-foreground bg-primary/10 rounded-3xl rounded-br-none pointer-events-none outline outline-[0.5px] outline-black"
        style={{ display: "none", zIndex: 4000 }}
      />

      {/* Custom Cursor */}
      <div
        ref={cursorRef}
        className="fixed top-0 left-0 pointer-events-none z-[9999]"
        style={{ opacity: 0, willChange: "transform" }}
      >
        <MousePointer2 className="w-5 h-5 fill-secondary stroke-primary" />
      </div>
    </div>
  );
};

export default Overlay;
