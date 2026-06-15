/**
 * InkControls.tsx
 * ------------------------------------------------------------------
 * Presentational control panel. Holds no animation state — it just
 * reflects values and reports changes up to <App>. Sliders work in the
 * UI-friendly 0..1 range; <App> stores exactly these values and passes
 * them straight to <LiquidInkCanvas>.
 */

import styles from "./InkControls.module.css";

export interface InkControlsValues {
  color: string;
  intensity: number; // 0..1
  size: number; // 0..1
  fluidity: number; // 0..1
  persistence: number; // 0..1
}

export interface InkControlsProps extends InkControlsValues {
  onColor: (value: string) => void;
  onIntensity: (value: number) => void;
  onSize: (value: number) => void;
  onFluidity: (value: number) => void;
  onPersistence: (value: number) => void;
  onAddDrop: () => void;
  onReset: () => void;
}

/** Curated, contextual ink palette (sumi, ai-indigo, shu-vermilion, …). */
const PRESETS: Array<{ name: string; color: string }> = [
  { name: "Sumi (black)", color: "#1b1b21" },
  { name: "Ai (indigo)", color: "#26345f" },
  { name: "Shu (vermilion)", color: "#b23a2e" },
  { name: "Matcha (green)", color: "#5d6b3a" },
  { name: "Kincha (amber)", color: "#9a6b27" },
  { name: "Murasaki (purple)", color: "#5b3b6b" },
];

interface SliderProps {
  id: string;
  label: string;
  value: number; // 0..1
  onChange: (value: number) => void;
}

function Slider({ id, label, value, onChange }: SliderProps) {
  const pct = Math.round(value * 100);
  return (
    <div className={styles.field}>
      <div className={styles.fieldHead}>
        <label className={styles.fieldLabel} htmlFor={id}>
          {label}
        </label>
        <span className={styles.fieldValue} aria-hidden="true">
          {pct}%
        </span>
      </div>
      <input
        id={id}
        className={styles.range}
        type="range"
        min={0}
        max={100}
        step={1}
        value={pct}
        // Width of the colored fill, exposed to CSS via a custom property.
        style={{ ["--fill" as string]: `${pct}%` }}
        aria-valuetext={`${pct} percent`}
        onChange={(e) => onChange(Number(e.target.value) / 100)}
      />
    </div>
  );
}

export default function InkControls(props: InkControlsProps) {
  const {
    color,
    intensity,
    size,
    fluidity,
    persistence,
    onColor,
    onIntensity,
    onSize,
    onFluidity,
    onPersistence,
    onAddDrop,
    onReset,
  } = props;

  const activeColor = color.toLowerCase();

  return (
    <section className={styles.panel} aria-label="Ink controls">
      <div className={styles.header}>
        <span className={styles.seal} aria-hidden="true" />
        <h2 className={styles.title}>Ink</h2>
      </div>

      {/* Color picker + readable hex + quick presets */}
      <div className={styles.colorRow}>
        <span className={styles.swatch} style={{ background: color }}>
          <input
            type="color"
            value={color}
            aria-label="Ink color"
            onChange={(e) => onColor(e.target.value)}
          />
        </span>
        <span className={styles.colorMeta}>
          <span className={styles.colorLabel}>Color</span>
          <span className={styles.colorValue}>{color.toUpperCase()}</span>
        </span>
      </div>

      <div className={styles.presets} role="group" aria-label="Ink palettes">
        {PRESETS.map((p) => (
          <button
            key={p.color}
            type="button"
            className={styles.preset}
            style={{ background: p.color }}
            data-active={p.color.toLowerCase() === activeColor}
            title={p.name}
            aria-label={`Ink ${p.name}`}
            aria-pressed={p.color.toLowerCase() === activeColor}
            onClick={() => onColor(p.color)}
          />
        ))}
      </div>

      {/* Sliders */}
      <div className={styles.sliders}>
        <Slider id="ink-intensity" label="Intensity" value={intensity} onChange={onIntensity} />
        <Slider id="ink-size" label="Size" value={size} onChange={onSize} />
        <Slider id="ink-fluidity" label="Fluidity" value={fluidity} onChange={onFluidity} />
        <Slider
          id="ink-persistence"
          label="Persistence"
          value={persistence}
          onChange={onPersistence}
        />
      </div>

      {/* Actions */}
      <div className={styles.buttons}>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          onClick={onAddDrop}
        >
          Add a drop
        </button>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnGhost}`}
          onClick={onReset}
        >
          Reset
        </button>
      </div>
    </section>
  );
}
