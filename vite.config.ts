import type { IncomingMessage } from "node:http";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { forLocalPair, HOST_PAIRS, holdsOn, hostRole, vercelDestination, vercelService, vercelSource } from "./src/hosts.ts";
import vercel from "./vercel.json" with { type: "json" };

const apiTarget = process.env.API_PROXY_TARGET ?? "http://127.0.0.1:3001";

// The api service's image builds the landing apart from the web service, and both must be the same bytes;
// the committed defaults are production's, so a Vercel build refuses the build-time variables the pages
// read. Vercel adds its own VITE_VERCEL_* names to every build; the pages read none of them.
const PAGE_VARIABLES = ["VITE_API_BASE_URL", "VITE_PUBLIC_CONTACT_EMAIL"];
const pageVariablesSet = Object.keys(loadEnv("production", process.cwd(), "VITE_")).filter((name) => PAGE_VARIABLES.includes(name));
if (process.env.VERCEL && pageVariablesSet.length > 0) {
  throw new Error(`Unset ${pageVariablesSet.join(", ")} in the Vercel project: the landing in the api image is built without them.`);
}

/** The web service's header rules in vercel.json, so `vite preview` serves the deployed CSP and caching. */
const deployedHeaders = vercel.services.web.headers.map((rule) => ({ rule, pattern: vercelSource(rule.source) }));

/** The address the request was sent to, or null when its Host can't be read. */
function addressOf(request: IncomingMessage) {
  try {
    return new URL(request.url ?? "/", `http://${request.headers.host ?? ""}`);
  } catch {
    return null;
  }
}

/**
 * vercel.json's host split, for `vite preview` on the local pair in src/hosts.ts: on an app host, the paths
 * its rewrites send to the api service go to the API's gate, which serves the landing at "/" (this build's
 * index.html, read from the API's appDir) and the sandbox; /sign-in and the files it needs are the web service's.
 */
function servedByVite(request: IncomingMessage) {
  const url = addressOf(request);
  if (!url) {
    return true;
  }
  const appHost = HOST_PAIRS.some((pair) => pair.app === url.hostname);
  return !appHost || vercelService(vercel.rewrites, url.hostname, url.pathname) !== "api";
}

/** vercel.json's rules for the app host alone. */
const appHostRules = <Rule extends { has?: { value: { eq: string } }[] }>(rules: Rule[]) =>
  rules.filter((rule) => rule.has?.some((condition) => condition.value.eq === HOST_PAIRS[0].app));
const toSite = appHostRules(vercel.redirects);
const signInApi = appHostRules(vercel.rewrites)
  .filter((rule) => rule.source.startsWith("/api/"))
  .map((rule) => vercelSource(rule.source));

/** The app host's redirect for `url`, to its local pair's site, or undefined. */
function siteRedirect(url: URL) {
  for (const rule of toSite) {
    const location = vercelDestination(rule, url.pathname);
    if (location !== null) {
      return { status: rule.permanent ? 308 : 307, location: forLocalPair(location, url) };
    }
  }
}

/**
 * The rest of the split, ahead of the proxy: an app host sends the resume's pages to its site, and a
 * site host has no sign-in API, as vercel.json's redirects and app-host-only rewrites have it. What
 * Vite answers gets vercel.json's headers.
 */
const hostRules: Plugin = {
  name: "host-rules",
  configurePreviewServer(server) {
    server.middlewares.use((request, response, next) => {
      const url = addressOf(request);
      const host = url ? hostRole(url) : undefined;
      const path = url?.pathname ?? "";
      const redirect = url && host?.role === "app" ? siteRedirect(url) : undefined;
      if (redirect) {
        response.writeHead(redirect.status, { Location: redirect.location }).end();
      } else if (host?.role === "site" && signInApi.some((pattern) => pattern.test(path))) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found.");
      } else {
        if (url && servedByVite(request) && !/^\/api(?:\/|$)/.test(path)) {
          for (const { rule } of deployedHeaders.filter(({ rule, pattern }) => pattern.test(path) && holdsOn(rule, url.hostname))) {
            for (const { key, value } of rule.headers) {
              // The local pair's CSP names its own origins.
              response.setHeader(key, forLocalPair(value, url));
            }
          }
        }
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
    // In order: the first key that matches wins.
    proxy: {
      "/api": apiTarget,
      "^/": {
        target: apiTarget,
        changeOrigin: true,
        bypass: (request) => (servedByVite(request) ? request.url : undefined),
        // The gate's CSP for the landing names production's hosts; the local pair's names its own.
        configure: (proxy) =>
          proxy.on("proxyRes", (proxied, request) => {
            const url = addressOf(request);
            const policy = proxied.headers["content-security-policy"];
            if (url && typeof policy === "string") {
              proxied.headers["content-security-policy"] = forLocalPair(policy, url);
            }
          }),
      },
    },
  },
});
