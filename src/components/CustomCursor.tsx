import { useEffect, useRef } from "react";
import { MousePointer2 } from "lucide-react";

export const CustomCursor = () => {
  const cursorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cursor = cursorRef.current;
    if (!cursor) return;

    let frame = 0;
    let x = 0;
    let y = 0;

    // Draws only after the mouse moved, at most once per frame. The previous
    // loop ran every frame for the life of the window, even when idle.
    const render = () => {
      frame = 0;
      cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };

    const handleMouseMove = (e: MouseEvent) => {
      x = e.clientX;
      y = e.clientY;
      // Over the transparent area the real cursor is shown (global.css
      // [data-passthrough]), so don't draw a second one there.
      const target = e.target;
      const overEmptySpace =
        target === document.documentElement ||
        target === document.body ||
        (target instanceof Element && target.hasAttribute("data-passthrough"));
      cursor.style.opacity = overEmptySpace ? "0" : "1";
      if (!frame) frame = requestAnimationFrame(render);
    };

    const hide = () => {
      cursor.style.opacity = "0";
    };

    document.addEventListener("mousemove", handleMouseMove, { passive: true });
    document.addEventListener("mouseleave", hide);
    window.addEventListener("blur", hide);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseleave", hide);
      window.removeEventListener("blur", hide);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div
      ref={cursorRef}
      className="fixed top-0 left-0 pointer-events-none z-[9999] opacity-0 will-change-transform"
      style={{
        transform: "translate3d(0px, 0px, 0)",
        transition: "opacity 0.1s ease-out",
      }}
    >
      <MousePointer2 className="w-5 h-5 fill-secondary stroke-primary" />
    </div>
  );
};
