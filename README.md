# TheWeb

The personal website of Jason Kim, a software engineer in Vancouver, Canada — experienced as a living solar system rendered in a wireframe light-drawing aesthetic. Built with React, TypeScript, Vite, React Three Fiber, GSAP, zustand, and Tailwind CSS.

## The experience

- The site is one persistent 3D scene: a slowly orbiting solar system on a pure black background, drawn entirely with thin luminous lines.
- Each section is a celestial body: Earth = Home, Saturn = Experience, Jupiter = How I Think, Mars = GitHub, Sun = Contact. Mercury, Venus, Uranus, and Neptune are non-interactive scenery.
- Navigation is by tabs (top nav), plus keyboard (arrows/Enter to move between sections, Escape to return). Selecting a section flies the camera in a ~270° sweep into the body; its moons and orbit trails fade in on approach. Every section has a real URL and supports deep links and browser history.
- One hidden entrance: on `/system`, a click or tap on the sun collapses it into a black hole at the unlinked `/void`, beside the sign-in. Escape, the pill, the wordmark, a tab, the phone back button, or Back re-form the sun; the Contact tab and Enter still fly to it as usual. Without WebGL there is no sun to click, and `/void` shows the plain overview. The sign-in takes the password, then a TOTP or backup code; signed in, `/void` shows the email (and "Member" for an invited member) and a Sign out button in place of the form. An invite link from the owner opens a registration form there instead. Every other page looks the same signed in or out.
- Moon radii are true to the real moon:planet ratios (orbit distances are stylized). Earth carries a glowing marker at Vancouver's coordinates.
- `prefers-reduced-motion` replaces camera flights with fast fades; mobile gets reduced line density, no bloom, and a bottom-sheet panel layout.
- Browser support: evergreen Chrome, Edge, Firefox, and Safari/iOS 16.4+ (the 3D scene requires WebGL2). If WebGL is unavailable, the site degrades gracefully: the tab navigation and all section content still work as plain HTML.

## Code layout

- `src/scene/` — the 3D world. `Scene.tsx` is the canvas and its render loop (frame pacing, adaptive quality); `SolarSystem.tsx` mounts every body and advances the clock; `config.ts` holds all celestial data; `registry.ts` holds the orbit clock and computes body positions; `CameraDirector.tsx` owns every camera transition, using the framing math in `cameraMath.ts`; `shaders.ts`/`geometry.ts` build the line-work materials and grids.
- `src/ui/` — the HTML overlay: chrome, panel choreography, one component per section under `panels/`, and the sign-in and invite registration under `signIn/`.
- `src/state/store.ts` — zustand store connecting scene and UI; `src/router.ts` maps views to URLs.
- `server/` — Express API; `api/` exposes it as Vercel Functions.

## Develop

```sh
npm install
cp .env.example .env
npm run dev
```

The frontend runs through Vite at `http://localhost:5173`, and the API runs locally at `http://127.0.0.1:3001` (loopback by default; deployment platforms set `HOST`). Vite proxies `/api` requests to the API. Use `npm test` for the API suites in `tests/` and `npm run test:ui` for Playwright browser checks in `ui-tests/`, including a smoke test of the production build (install the browser once with `npx playwright install chromium`). Create a production build with `npm run build`; preview it with `npm run preview`, which serves `vercel.json`'s security headers; start the compiled API with `npm run start:api`. `npm run lint` runs Biome and `npm run typecheck` checks all TypeScript projects.

The Playwright specs sit in one folder per group under `ui-tests/`. CI runs each group as its own job, and the `ui-tests` check passes only when every group passes:

- `navigation/` — tabs, keyboard, deep links, Back/Forward, captions, no page flash on a tab switch, and a camera that holds still after each flight.
- `motion/` — full-motion flights with bloom, frame pacing, and draw-call budgets.
- `devices/` — phone layouts and the no-WebGL fallback.
- `content/` — the contact form, the GitHub panel's forced-colors focus outlines, the visual baselines, and the real API behind the Vite proxy.
- `black-hole/` — the sun's collapse into the black hole and back, and `/void`.
- `sign-in/` — the sign-in form and the invite registration at `/void`: what opens and closes it (keys, the pill, the wordmark, tabs, the phone back button, Back/Forward, including Back from a phone section's open sheet), its title, layout, visibility, focus, forced-colors focus outlines, messages, and each `/api/auth/*` and `/api/me` reply (stubbed) through to the signed-in state.
- `production/` — the built bundle under `vercel.json`'s headers, including the registration's QR code (the `prod` Playwright project).

Run one group as CI does with `UI_GROUP=<folder> npm run test:ui`; outside `production/` it skips the production build. Put a new spec in the folder that fits it; a new folder also needs its name in the CI matrix (`tests/uiGroups.test.ts` checks both).

## API

The API exposes `GET /api/health`, `GET /api/age`, `GET /api/github`, `POST /api/contact`, and sign-in with invite registration under `/api/auth/*` plus `GET /api/me`.

- **Sign-in:** Better Auth with Postgres; password plus a TOTP or backup code, for the owner (`AUTH_OWNER_EMAIL`) and for members who registered with an invite from the owner's `npm run owner:invite`. `GET /api/me` returns 200 with the email and role (`owner` or `member`) only after both steps, and 503 while sign-in is not configured. The owner scripts (`npm run owner:*`) and `npm run db:migrate` ask in the terminal for any setting the shell doesn't export, with the database URL and `BETTER_AUTH_SECRET` hidden. Setup: [docs/owner-sign-in.md](docs/owner-sign-in.md).

- **Age:** configure `PROFILE_BIRTH_YEAR`, `PROFILE_BIRTH_MONTH`, and `PROFILE_TIME_ZONE` server-side. Only the computed age is returned; the browser caches it for one hour.
- **GitHub:** proxies the GitHub API with a one-hour server-side cache, CDN caching (`s-maxage`), a failure backoff, and stale data when a refresh fails. Without `GITHUB_TOKEN` it returns featured repositories only; with a token it also returns the real contribution calendar shown on the GitHub section. Use a fine-grained token with **no repository access** — a token that can read private repos would publish private-repo contribution counts in the public calendar. `GITHUB_USERNAME` defaults to `Gahyki`.
- **Contact:** delivery stays disabled until `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and `CONTACT_FROM` are configured server-side with a provider authorized to send from that address. Messages deliver to the server-only `CONTACT_TO` (defaults to `contact@gahyki.com`). `VITE_PUBLIC_CONTACT_EMAIL` controls the public fallback address shown on the page and is intentionally exposed in the bundle. Never put private destinations or credentials in `VITE_` variables.

The API validates and size-limits JSON, restricts browser origins (`APP_ORIGIN` is a comma-separated exact-origin allowlist), uses security headers, and rate-limits contact submissions per IP (`CONTACT_RATE_LIMIT`, `CONTACT_RATE_LIMIT_WINDOW_MS`). `server/index.ts` binds `127.0.0.1` unless the platform sets `HOST`. `TRUST_PROXY_HOPS` defaults to `1` on Vercel (detected via the `VERCEL` env var) and is set to `1` in the Render configuration, so rate limits use the client IP forwarded by exactly one managed-host proxy; everywhere else it defaults to `0`. Rate-limit state is in memory for a single-instance deployment; add a shared store before scaling out. Use Node.js 26 for deployment.

## Deploy

The frontend and API deploy together on Vercel (`api/*.ts` are Vercel Functions; `vercel.json` rewrites everything else to the SPA). `render.yaml` and the `Dockerfile` remain for a long-running container deployment of the API.
