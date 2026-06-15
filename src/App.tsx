/**
 * App.tsx
 * ------------------------------------------------------------------
 * Composition root. Owns the user-facing control values (and *only*
 * those — never per-frame animation state), wires them to both
 * <InkControls> and <LiquidInkCanvas>, and routes the two action
 * buttons to the canvas's imperative handle.
 */

import { useRef, useState } from "react";
import LiquidInkCanvas, { type LiquidInkCanvasHandle } from "./components/LiquidInkCanvas";
import InkControls from "./components/InkControls";

const INITIAL_INK = "#26345f"; // ai-indigo

export default function App() {
  // The single source of truth for the controls. Plain React state is fine
  // here because these only change on user input, never every frame.
  const [color, setColor] = useState(INITIAL_INK);
  const [intensity, setIntensity] = useState(0.5);
  const [size, setSize] = useState(0.5);
  const [fluidity, setFluidity] = useState(0.58);
  const [persistence, setPersistence] = useState(0.74);

  const canvasRef = useRef<LiquidInkCanvasHandle>(null);

  return (
    <main className="app">
      <LiquidInkCanvas
        ref={canvasRef}
        initialInkColor={INITIAL_INK}
        backgroundMode="washi"
        maxInkSources={180}
        autoAnimate
        color={color}
        intensity={intensity}
        size={size}
        fluidity={fluidity}
        persistence={persistence}
      />

      {/* Discreet title — purely decorative, never blocks the canvas. */}
      <header className="app-head" aria-label="Title">
        <h1 className="app-head__title" lang="ja">
          墨流し和紙
        </h1>
      </header>

      <InkControls
        color={color}
        intensity={intensity}
        size={size}
        fluidity={fluidity}
        persistence={persistence}
        onColor={setColor}
        onIntensity={setIntensity}
        onSize={setSize}
        onFluidity={setFluidity}
        onPersistence={setPersistence}
        onAddDrop={() => canvasRef.current?.addRandomDrop()}
        onReset={() => canvasRef.current?.reset()}
      />
    </main>
  );
}
