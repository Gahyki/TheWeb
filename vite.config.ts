import type { IncomingMessage } from "node:http";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { HOST_PAIRS, hostRole } from "./src/hosts.ts";
import vercel from "./vercel.json" with { type: "json" };

const apiTarget = process.env.API_PROXY_TARGET ?? "http://127.0.0.1:3001";

/** vercel.json's site-wide response headers (not its per-host ones), so `vite preview` serves the deployed CSP. */
const deployedHeaders = Object.fromEntries(
  vercel.headers
    .filter((rule) => rule.source === "/(.*)" && !("has" in rule) && !("missing" in rule))
    .flatMap((rule) => rule.headers)
    .map(({ key, value }) => [key, value]),
);

/** The address the request was sent to, or null when its Host can't be read. */
function addressOf(request: IncomingMessage) {
  try {
    return new URL(request.url ?? "/", `http://${request.headers.host ?? ""}`);
  } catch {
    return null;
  }
}

/**
 * vercel.json's host split, for `vite preview` on the local pair in src/hosts.ts: on an app host,
 * only /void and the resume files it needs are Vite's; every other path goes to the API's sandbox gate.
 */
function servedByVite(request: IncomingMessage) {
  const url = addressOf(request);
  if (!url) {
    return true;
  }
  const appHost = HOST_PAIRS.some((pair) => pair.app === url.hostname);
  return !appHost || /^\/(?:void|favicon\.svg|robots\.txt|assets\/.+)$/.test(url.pathname);
}

/** vercel.json's rules for the app host alone, with their sources as tests/vercelConfig.test.ts reads them. */
const appHostRules = <Rule extends { source: string; has?: { value: { eq: string } }[] }>(rules: Rule[]) =>
  rules
    .filter((rule) => rule.has?.some((condition) => condition.value.eq === HOST_PAIRS[0].app))
    .map((rule) => ({ ...rule, pattern: new RegExp(`^${rule.source.replace(/:(\w+)\(/g, "(?:")}$`) }));
const toSite = appHostRules(vercel.redirects);
const signInApi = appHostRules(vercel.rewrites).filter((rule) => rule.source.startsWith("/api/"));

/**
 * The rest of the split, ahead of the proxy: an app host sends the resume's pages to its site, and a
 * site host has no sign-in API, as vercel.json's redirects and app-host-only rewrites have it.
 */
const hostRules: Plugin = {
  name: "host-rules",
  configurePreviewServer(server) {
    server.middlewares.use((request, response, next) => {
      const url = addressOf(request);
      const host = url ? hostRole(url) : undefined;
      const path = url?.pathname ?? "";
      const redirect = toSite.find((rule) => rule.pattern.test(path));
      if (host?.role === "app" && redirect) {
        response.writeHead(redirect.permanent ? 308 : 307, { Location: `${host.site}${path}` }).end();
      } else if (host?.role === "site" && signInApi.some((rule) => rule.pattern.test(path))) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found.");
      } else {
        next();
      }
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), hostRules],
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
    // Vercel sends no CORS headers; these add Vary: Origin, which changes what the browser reuses from its cache.
    cors: false,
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
