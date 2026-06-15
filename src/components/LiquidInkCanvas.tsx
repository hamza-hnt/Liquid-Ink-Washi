/**
 * LiquidInkCanvas.tsx
 * ------------------------------------------------------------------
 * React wrapper around the WebGL `FluidSimulation`.
 *
 * React's only jobs: mount/unmount the sim, forward control values when
 * props change, route pointer input to the sim, and expose imperative
 * actions to the parent. The 60fps loop lives entirely in the sim, so no
 * React re-render ever touches it.
 *
 * Ink is laid down on plain pointer *movement* — no click required. The
 * pointer delta also drives the flow, so the ink follows the cursor.
 */

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { FluidSimulation } from "../lib/fluid";

export interface LiquidInkCanvasHandle {
  /** Drop ink at a random spot (the "Ajouter une goutte" button). */
  addRandomDrop: () => void;
  /** Clear the canvas back to bare paper. */
  reset: () => void;
}

export interface LiquidInkCanvasProps {
  initialInkColor?: string;
  backgroundMode?: "washi" | "parchment" | "plain";
  /** Kept for API compatibility; the fluid sim is grid-based, not particle-based. */
  maxInkSources?: number;
  autoAnimate?: boolean;

  /* Live controls (driven by InkControls). */
  color?: string;
  intensity?: number; // 0..1
  size?: number; // 0..1
  fluidity?: number; // 0..1
  persistence?: number; // 0..1
}

/** "#rrggbb" → [r, g, b] in 0..1. */
function hexToRgb01(hex: string): [number, number, number] {
  let h = hex.trim().replace("#", "");
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  if (Number.isNaN(n) || h.length !== 6) return [0.15, 0.2, 0.37];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// Cursor ring radius in CSS px — mirrors the sim's splat size mapping.
const brushRadiusPx = (size: number) => 16 + size * 104;

const LiquidInkCanvas = forwardRef<LiquidInkCanvasHandle, LiquidInkCanvasProps>(
  function LiquidInkCanvas(
    {
      initialInkColor = "#26345f",
      backgroundMode = "washi",
      autoAnimate = true,
      color,
      intensity = 0.62,
      size = 0.5,
      fluidity = 0.58,
      persistence = 0.74,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const cursorRef = useRef<HTMLDivElement>(null);
    const simRef = useRef<FluidSimulation | null>(null);
    const sizeRef = useRef(size); // latest brush size for cursor/throttle

    const [failed, setFailed] = useState(false);

    const activeColor = color ?? initialInkColor;

    // --- mount: sim, resize observer, pointer input -----------------------
    useEffect(() => {
      const container = containerRef.current;
      const canvas = canvasRef.current;
      const cursor = cursorRef.current;
      if (!container || !canvas || !cursor) return;

      let sim: FluidSimulation;
      try {
        sim = new FluidSimulation(canvas, { autoAnimate });
      } catch (err) {
        console.error("Liquid ink: WebGL init failed —", err);
        setFailed(true);
        return;
      }
      simRef.current = sim;
      sim.setParams({
        color: hexToRgb01(color ?? initialInkColor),
        intensity,
        size,
        fluidity,
        persistence,
      });

      const rect = container.getBoundingClientRect();
      sim.resize(rect.width, rect.height);
      sim.seedAmbient();
      sim.start();

      const ro = new ResizeObserver(() => {
        const r = container.getBoundingClientRect();
        sim.resize(r.width, r.height);
      });
      ro.observe(container);

      // --- custom cursor ring -------------------------------------------
      const sizeCursor = () => {
        const d = brushRadiusPx(sizeRef.current) * 2;
        cursor.style.width = d + "px";
        cursor.style.height = d + "px";
      };
      const moveCursor = (x: number, y: number) => {
        cursor.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
      };
      const showCursor = (x: number, y: number) => {
        sizeCursor();
        moveCursor(x, y);
        cursor.style.opacity = "1";
      };
      const hideCursor = () => {
        cursor.style.opacity = "0";
      };

      // --- pointer input → fluid splats ---------------------------------
      // Normalized coords with a flipped Y (WebGL UV origin is bottom-left).
      const toUv = (e: PointerEvent) => {
        const r = canvas.getBoundingClientRect();
        return {
          x: (e.clientX - r.left) / r.width,
          y: 1 - (e.clientY - r.top) / r.height,
          px: e.clientX - r.left,
          py: e.clientY - r.top,
        };
      };

      let pressing = false;
      let lastX = 0.5;
      let lastY = 0.5;

      const onDown = (e: PointerEvent) => {
        pressing = true;
        canvas.setPointerCapture(e.pointerId);
        const { x, y, px, py } = toUv(e);
        lastX = x;
        lastY = y;
        sim.burst(x, y); // a richer bloom on press
        showCursor(px, py);
      };

      const onMove = (e: PointerEvent) => {
        const { x, y, px, py } = toUv(e);
        moveCursor(px, py);
        if (cursor.style.opacity !== "1") cursor.style.opacity = "1";

        // Hover already paints. The delta drives the flow direction.
        const dx = x - lastX;
        const dy = y - lastY;
        lastX = x;
        lastY = y;
        sim.splat(x, y, dx, dy, pressing ? 1 : 0.6);
      };

      const endStroke = (e: PointerEvent) => {
        pressing = false;
        try {
          canvas.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
      };

      const onEnter = (e: PointerEvent) => {
        const { x, y, px, py } = toUv(e);
        lastX = x; // anchor so we don't fling ink from the last exit point
        lastY = y;
        showCursor(px, py);
      };
      const onLeave = () => {
        pressing = false;
        hideCursor();
      };

      canvas.addEventListener("pointerdown", onDown);
      canvas.addEventListener("pointermove", onMove);
      canvas.addEventListener("pointerup", endStroke);
      canvas.addEventListener("pointercancel", endStroke);
      canvas.addEventListener("pointerenter", onEnter);
      canvas.addEventListener("pointerleave", onLeave);

      return () => {
        ro.disconnect();
        canvas.removeEventListener("pointerdown", onDown);
        canvas.removeEventListener("pointermove", onMove);
        canvas.removeEventListener("pointerup", endStroke);
        canvas.removeEventListener("pointercancel", endStroke);
        canvas.removeEventListener("pointerenter", onEnter);
        canvas.removeEventListener("pointerleave", onLeave);
        sim.destroy();
        simRef.current = null;
      };
      // Mount once; live params handled by the effects below.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // --- forward live control values --------------------------------------
    useEffect(() => {
      sizeRef.current = size;
      simRef.current?.setParams({
        color: hexToRgb01(activeColor),
        intensity,
        size,
        fluidity,
        persistence,
      });
    }, [activeColor, intensity, size, fluidity, persistence]);

    useEffect(() => {
      simRef.current?.setAutoAnimate(autoAnimate);
    }, [autoAnimate]);

    // --- imperative handle for the parent's buttons -----------------------
    useImperativeHandle(ref, () => ({
      addRandomDrop() {
        const sim = simRef.current;
        if (!sim) return;
        const m = 0.18; // keep away from the edges
        sim.burst(m + Math.random() * (1 - 2 * m), m + Math.random() * (1 - 2 * m));
      },
      reset() {
        simRef.current?.reset();
      },
    }));

    return (
      <div ref={containerRef} className={`ink-stage ink-stage--${backgroundMode}`}>
        <canvas ref={canvasRef} className="ink-canvas" />
        <div ref={cursorRef} className="ink-cursor" aria-hidden="true" />
        {failed && (
          <div className="ink-fallback" role="alert">
            Your browser doesn’t support WebGL2, which is required for the liquid ink.
          </div>
        )}
      </div>
    );
  }
);

export default LiquidInkCanvas;
