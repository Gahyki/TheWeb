import { defineConfig } from "@playwright/test";
import { API_PORT, APP, APP_BUILD_DIR, PREVIEW_PORT } from "./ui-tests/app-host/accounts";
import { readUiGroup } from "./ui-tests/groups";

// CI runs one group (a folder under ui-tests/) per job; unset runs every spec.
const uiGroup = readUiGroup(process.env.UI_GROUP);
const runsProd = !uiGroup || uiGroup === "production";
const runsAppHost = !uiGroup || uiGroup === "app-host";

export default defineConfig({
  testDir: "./ui-tests",
  testMatch: uiGroup ? `ui-tests/${uiGroup}/**/*.spec.ts` : "**/*.spec.ts",
  fullyParallel: true,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  // A CI job is cancelled at 15 minutes with no report; stop first so the
  // failure report still uploads.
  globalTimeout: process.env.CI && uiGroup ? 12 * 60_000 : 0,
  use: {
    baseURL: "http://127.0.0.1:4174",
    browserName: "chromium",
    // CI runners render WebGL in software; full-motion sweeps can outlive
    // every timeout there. The app honors reduced motion end to end.
    reducedMotion: "reduce",
    // Debuggable CI failures: traces are uploaded as artifacts.
    trace: "retain-on-failure",
  },
  projects: [
    // Unnamed, so snapshot file names stay project-free.
    { testIgnore: ["ui-tests/production/**", "ui-tests/app-host/**"] },
    // The built bundle under vercel.json's headers (see vite.config.ts).
    ...(runsProd
      ? [{ name: "prod", testMatch: "ui-tests/production/**/*.spec.ts", use: { baseURL: "http://127.0.0.1:4175" } }]
      : []),
    // The site and app hosts apart, as vercel.json splits them, with a real sign-in and the app host's gate.
    ...(runsAppHost ? [{ name: "app-host", testMatch: "ui-tests/app-host/**/*.spec.ts", use: { baseURL: APP } }] : []),
  ],
  // The Kotlin API runs for real so wiring.spec.ts and prod.spec.ts can exercise
  // the Vite→API proxy path; all other specs stub /api/* with page.route().
  // It needs `npm run build:api` first, and Java 25.
  webServer: [
    {
      command: "npm run start:api",
      url: "http://127.0.0.1:3001/api/health",
      // Pin against ambient PORT/.env overrides desyncing the server from
      // the health-check URL and the Vite proxy, whose changeOrigin sends Host 127.0.0.1.
      env: { PORT: "3001", ALLOWED_HOSTS: "127.0.0.1" },
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: "npm run dev:web -- --host 127.0.0.1 --port 4174",
      url: "http://127.0.0.1:4174",
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    ...(runsProd
      ? [
          {
            command: "npx vite build && npx vite preview --host 127.0.0.1 --port 4175 --strictPort",
            url: "http://127.0.0.1:4175",
            // Never reuse: a leftover preview would serve a stale build.
            reuseExistingServer: false,
            timeout: 120_000,
          },
        ]
      : []),
    ...(runsAppHost
      ? [
          {
            // The real app with its own fresh database on TEST_DATABASE_URL's server (see the app-host group in README.md).
            command: "npm run build:sandbox && java -cp 'backend/build/test-server/lib/*' com.gahyki.theweb.fixture.AppHostFixtureKt",
            url: `http://127.0.0.1:${API_PORT}/api/health`,
            // Fresh accounts each run.
            reuseExistingServer: false,
            timeout: 120_000,
            // Time to drop its database.
            gracefulShutdown: { signal: "SIGTERM" as const, timeout: 10_000 },
          },
          {
            // Its own outDir, so it never races the prod project's dist; --bypass-lock lets both
            // builds and previews of this project run at once.
            command: `npx vite build --bypass-lock --outDir ${APP_BUILD_DIR} && npx vite preview --bypass-lock --outDir ${APP_BUILD_DIR} --host 127.0.0.1 --port ${PREVIEW_PORT} --strictPort`,
            url: `http://127.0.0.1:${PREVIEW_PORT}`,
            env: { API_PROXY_TARGET: `http://127.0.0.1:${API_PORT}` },
            reuseExistingServer: false,
            timeout: 120_000,
          },
        ]
      : []),
  ],
});
