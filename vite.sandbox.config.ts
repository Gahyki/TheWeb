import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// The private sandbox's own build: never into dist/, which every host serves.
// The api service's image holds build/sandbox, and the backend's gate serves it after the account check.
export default defineConfig({
  root: fileURLToPath(new URL("./sandbox", import.meta.url)),
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL("./build/sandbox", import.meta.url)),
    emptyOutDir: true,
    assetsDir: "sandbox-assets",
  },
});
