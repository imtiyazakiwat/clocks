import { useCallback, useRef, useSyncExternalStore } from "react";
import {
  getPanelSize,
  resetPanelSize,
  setPanelSize,
  subscribePanelSize,
} from "@/lib/mobile-share";

type Edge = "right" | "bottom" | "corner";

const HANDLE_CLASSES: Record<Edge, string> = {
  right: "top-0 -right-1 h-full w-2 cursor-ew-resize",
  bottom: "-bottom-1 left-0 h-2 w-full cursor-ns-resize",
  corner: "-bottom-1 -right-1 h-4 w-4 cursor-nwse-resize",
};

/**
 * Sizes the shared screen panel and lets the user stretch it from its right
 * edge, bottom edge or bottom-right corner. Double-click a handle to reset.
 */
export const ResizableFrame = ({ children }: { children: React.ReactNode }) => {
  const size = useSyncExternalStore(subscribePanelSize, getPanelSize);
  const drag = useRef<{
    edge: Edge;
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);

  const onPointerDown = useCallback(
    (edge: Edge) => (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const current = getPanelSize();
      // Screen coordinates stay valid while the window itself grows or moves.
      drag.current = { edge, x: e.screenX, y: e.screenY, ...current };
    },
    []
  );

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    setPanelSize(
      {
        width: d.edge === "bottom" ? d.width : d.width + e.screenX - d.x,
        height: d.edge === "right" ? d.height : d.height + e.screenY - d.y,
      },
      false
    );
  }, []);

  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setPanelSize(getPanelSize(), true);
  }, []);

  return (
    <div
      data-click-target
      className="relative shrink-0"
      style={{ width: size.width, height: size.height }}
    >
      {children}
      {(Object.keys(HANDLE_CLASSES) as Edge[]).map((edge) => (
        <div
          key={edge}
          className={`absolute z-10 ${HANDLE_CLASSES[edge]}`}
          title="Drag to resize. Double-click to reset."
          onPointerDown={onPointerDown(edge)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={resetPanelSize}
        />
      ))}
      {/* Visible grip in the corner. */}
      <svg
        className="pointer-events-none absolute bottom-1 right-1 h-3 w-3 text-muted-foreground/70"
        viewBox="0 0 12 12"
        aria-hidden
      >
        <path
          d="M11 5L5 11M11 9L9 11"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
};
