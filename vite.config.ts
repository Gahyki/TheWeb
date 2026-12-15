import type { IncomingMessage } from "node:http";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { HOST_PAIRS } from "./src/hosts.ts";
import vercel from "./vercel.json" with { type: "json" };

const apiTarget = process.env.API_PROXY_TARGET ?? "http://127.0.0.1:3001";

/** vercel.json's site-wide response headers (not its per-host ones), so `vite preview` serves the deployed CSP. */
const deployedHeaders = Object.fromEntries(
  vercel.headers
    .filter((rule) => rule.source === "/(.*)" && !("has" in rule) && !("missing" in rule))
    .flatMap((rule) => rule.headers)
    .map(({ key, value }) => [key, value]),
);

/**
 * vercel.json's host split, for `vite preview` on the local pair in src/hosts.ts: on an app host,
 * only /void and the resume files it needs are Vite's; every other path goes to the API's sandbox gate.
 */
function servedByVite(request: IncomingMessage) {
  let url: URL;
  try {
    url = new URL(request.url ?? "/", `http://${request.headers.host ?? ""}`);
  } catch {
    return true;
  }
  const appHost = HOST_PAIRS.some((pair) => pair.app === url.hostname);
  return !appHost || /^\/(?:void|favicon\.svg|robots\.txt|assets\/.+)$/.test(url.pathname);
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    // Library code ships in its own chunks, so a deploy that only changes
    // app code keeps their file names and browsers reuse them.
    // three-vendor is ~1 MB minified, hence the raised warning limit.
    chunkSizeWarningLimit: 1100,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react-vendor", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            {
              name: "three-vendor",
              test: /node_modules[\\/](three|postprocessing|n8ao|maath|@react-three[\\/][^\\/]+)[\\/]/,
              priority: 20,
            },
            { name: "vendor", test: /node_modules[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
  server: {
    strictPort: true,
    // Optional dev preview through an HTTPS tunnel: set TUNNEL_HOST to the
    // tunnel's host suffix (e.g. ".example.dev"). Bind stays loopback; HMR
    // websockets ride the tunnel's HTTPS edge.
    ...(process.env.TUNNEL_HOST
      ? {
          allowedHosts: [process.env.TUNNEL_HOST],
          hmr: { protocol: "wss", clientPort: 443 },
        }
      : {}),
    proxy: {
      "/api": apiTarget,
    },
  },
  preview: {
    headers: deployedHeaders,
    // In order: the first key that matches wins.
    proxy: {
      "/api": apiTarget,
      "^/": {
        target: apiTarget,
        changeOrigin: true,
        bypass: (request) => (servedByVite(request) ? request.url : undefined),
      },
    },
  },
});
