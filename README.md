# Liquid Ink Washi (墨流し和紙)

An interactive liquid-ink effect on an aged Japanese washi-paper background.
Move your cursor and the ink flows, accumulates, and mixes like pigment soaking
into paper. Built with React + Vite + TypeScript and a small WebGL2 fluid
simulation — no backend, no heavy UI deps.

## Run

```bash
npm install
npm run dev       # http://localhost:5173
```

```bash
npm run build     # type-check + production bundle (dist/)
npm run preview   # serve the build
```

Requires Node 18+ and a browser with WebGL2.

## Controls

- **Color** — ink color + quick Japanese-ink presets
- **Intensity** — how much ink per stroke
- **Size** — brush radius
- **Fluidity** — flow strength, swirl, momentum
- **Persistence** — how long ink lingers before fading
- **Add a drop** / **Reset**

Just move the pointer over the canvas to paint — no click needed (touch works too).

## `LiquidInkCanvas` props

| Prop | Type | Default | Notes |
| --- | --- | --- | --- |
| `initialInkColor` | hex | `#26345f` | starting ink color |
| `backgroundMode` | `"washi" \| "parchment" \| "plain"` | `"washi"` | paper backdrop |
| `autoAnimate` | `boolean` | `true` | a few gentle seed drops on load |
| `maxInkSources` | `number` | `180` | kept for API compatibility |
| `color` / `intensity` / `size` / `fluidity` / `persistence` | string / 0–1 | — | live controls |

Imperative handle (via `ref`): `addRandomDrop()`, `reset()`.

## How it works

A GPU fluid simulation (WebGL2): each frame advects a velocity field
(advection → vorticity confinement → pressure solve) and carries a colored dye
field along it. The dye persists and accumulates, colors mix by density, and the
canvas is drawn with `mix-blend-mode: multiply` so the ink darkens the paper like
real pigment. The washi texture is pure CSS.

## Structure

```
src/
├─ App.tsx                                  # control state + composition
├─ styles/global.css                        # washi paper, layout, cursor
├─ components/
│  ├─ LiquidInkCanvas.tsx                    # React ⇄ sim bridge (pointer input)
│  ├─ InkControls.tsx + .module.css         # control panel
└─ lib/fluid.ts                             # the WebGL2 fluid simulation
```
