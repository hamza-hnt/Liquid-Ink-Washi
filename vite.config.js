import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// Minimal Vite + React + TS setup. No backend, runs fully client-side.
export default defineConfig({
    plugins: [react()],
});
