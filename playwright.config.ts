import { defineConfig } from "@playwright/test";
import { readUiGroup } from "./ui-tests/groups";

const SUPABASE_TEST_ENV = {
  VITE_SUPABASE_URL: "https://test-project.supabase.co",
  VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
};

// CI runs one group (a folder under ui-tests/) per job; unset runs every spec.
const uiGroup = readUiGroup(process.env.UI_GROUP);
const runsProd = !uiGroup || uiGroup === "production";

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
    { testIgnore: "ui-tests/production/**" },
    // The built bundle under vercel.json's headers (see vite.config.ts).
    ...(runsProd
      ? [{ name: "prod", testMatch: "ui-tests/production/**/*.spec.ts", use: { baseURL: "http://127.0.0.1:4175" } }]
      : []),
  ],
  // The API runs for real so wiring.spec.ts and prod.spec.ts can exercise
  // the Vite→API proxy path; all other specs stub /api/* with page.route().
  webServer: [
    {
      command: "npm run dev:api",
      url: "http://127.0.0.1:3001/api/health",
      // Pin against ambient PORT/.env overrides desyncing the server from
      // the health-check URL and the Vite proxy.
      env: { PORT: "3001" },
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: "npm run dev:web -- --host 127.0.0.1 --port 4174",
      url: "http://127.0.0.1:4174",
      env: SUPABASE_TEST_ENV,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    ...(runsProd
      ? [
          {
            command: "npx vite build && npx vite preview --host 127.0.0.1 --port 4175 --strictPort",
            url: "http://127.0.0.1:4175",
            env: SUPABASE_TEST_ENV,
            // Never reuse: a leftover preview would serve a stale build.
            reuseExistingServer: false,
            timeout: 120_000,
          },
        ]
      : []),
  ],
});
