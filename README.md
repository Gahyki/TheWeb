# TheWeb

The personal website of Jason Kim, a software engineer in Vancouver, Canada — experienced as a living solar system rendered in a wireframe light-drawing aesthetic. Built with React, TypeScript, Vite, React Three Fiber, GSAP, zustand, and Tailwind CSS.

## The experience

- The site is one persistent 3D scene: a slowly orbiting solar system on a pure black background, drawn entirely with thin luminous lines.
- Each section is a celestial body: Earth = Home, Saturn = Experience, Jupiter = How I Think, Mars = GitHub, Sun = Contact. Mercury, Venus, Uranus, and Neptune are non-interactive scenery.
- Navigation is by tabs (top nav; a bottom tab bar on phones), scrolling or swiping between sections, and the keyboard (arrows/Enter to move between sections, Escape to return). Selecting a section flies the camera in a ~270° sweep into the body; its moons and orbit trails fade in on approach. Every section has a real URL and supports deep links and browser history.
- One hidden entrance: on `/system`, a click or tap on the sun collapses it into a black hole, then `app.gahyki.com/void`, the sign-in host, opens with the hole formed beside the sign-in. Escape, the pill, the wordmark, a tab, the phone back button, or Back go back to the site; all but Back play the way out on `/void` first, and the site opens where it ended. The Contact tab and Enter still fly to the sun as usual. Without WebGL there is no sun to click, and `/void` goes to the plain overview. The sign-in takes the password, then a TOTP or backup code, and then the owner and members land on a private sandbox at `app.gahyki.com/`, which has nothing from the resume: for now it shows who is signed in and a Sign out button. An invite link from the owner opens a registration form at `/void` instead. Every page of the public site looks the same signed in or out. On `localhost` and `127.0.0.1` the site and the sign-in share one host, and signed in, `/void` shows the email and a Sign out button in place of the form.
- Moon radii are true to the real moon:planet ratios (orbit distances are stylized). Earth carries a glowing marker at Vancouver's coordinates.
- `prefers-reduced-motion` replaces camera flights with fast fades; mobile gets reduced line density, no bloom, and a bottom-sheet panel layout.
- Browser support: evergreen Chrome, Edge, Firefox, and Safari/iOS 16.4+ (the 3D scene requires WebGL2). If WebGL is unavailable, the site degrades gracefully: the tab navigation and all section content still work as plain HTML.

## Code layout

- `src/scene/` — the 3D world. `Scene.tsx` is the canvas and its render loop (frame pacing, adaptive quality); `SolarSystem.tsx` mounts every body and advances the clock; `config.ts` holds all celestial data; `registry.ts` holds the scene's seed, clocks and camera state (what a move to the other host carries) and computes body positions; `CameraDirector.tsx` owns every camera transition, using the framing math in `cameraMath.ts`; `shaders.ts`/`geometry.ts` build the line-work materials and grids.
- `src/ui/` — the HTML overlay: chrome, panel choreography, one component per section under `panels/`, the phone reel captions, sheets and tab bar under `mobile/`, and the sign-in and invite registration under `signIn/`.
- `src/state/store.ts` — zustand store connecting scene and UI; `src/router.ts` maps views to URLs.
- `server/` — Express API; `api/` exposes it as Vercel Functions. `server/sandbox.ts` is the sandbox gate: it serves the sandbox only after the same account check as `/api/me`.
- `sandbox/` — the private sandbox page, its own Vite build (`vite.sandbox.config.ts`) into `build/sandbox`, never `dist/`.
- `src/hosts.ts` — the site and sign-in host pairs (`www`/`app.gahyki.com`, and `site.localhost`/`app.localhost` for local runs).
- `src/crossHost.ts` — moving between the two hosts: the collapse or the way out plays on the page it starts on, which then holds its scene still until the other host's page opens where it ended. An `#arrived=` fragment (`src/handOffMarker.ts`) carries only numbers: the scene's random seed, its clocks and the camera's angle and framing, so the new page draws on the same stars, planets and view; the page takes any such fragment out of the address bar, and ignores one it can't read.

## Develop

```sh
npm install
cp .env.example .env
npm run dev
```

The frontend runs through Vite at `http://localhost:5173`, and the API runs locally at `http://127.0.0.1:3001` (loopback by default; deployment platforms set `HOST`). Vite proxies `/api` requests to the API. Use `npm test` for the unit tests in `tests/` and `npm run test:ui` for Playwright browser checks in `ui-tests/`, including a smoke test of the production build (install the browser once with `npx playwright install chromium`). Create a production build with `npm run build` (it builds the sandbox too, or alone with `npm run build:sandbox`); preview it with `npm run preview`, which serves `vercel.json`'s security headers; start the compiled API with `npm run start:api`.

Both hosts locally: `vite preview` serves `site.localhost` and `app.localhost` (on its own port) the way `vercel.json` splits `www` and `app`: `app.localhost` sends the resume's pages to `site.localhost` and every other path except `/void` and the resume's files to the API's sandbox gate, and `site.localhost` answers 404 for `/api/auth/*` and `/api/me`. It is close, not exact (`site.localhost/void`, for one, moves to the app host from the page, where Vercel answers a 307); `tests/config/vercelConfig.test.ts` checks `vercel.json` itself. `API_PROXY_TARGET` moves the API it proxies to (default `http://127.0.0.1:3001`). Run the API with `npm run dev:api`, `BETTER_AUTH_URL=http://app.localhost:4173`, `APP_ORIGIN=http://site.localhost:4173` (the contact form's origin), a `BETTER_AUTH_SECRET`, an `AUTH_OWNER_EMAIL` and a local database, then `npm run build:sandbox && npx vite build && npm run preview`, and open `http://app.localhost:4173/void`. To make a local owner, run `npm run db:migrate`, then `npm run owner:create` with the API's database, `AUTH_OWNER_EMAIL` and `BETTER_AUTH_SECRET`, and type `http://app.localhost:4173` at its `BETTER_AUTH_URL` prompt (Enter gives production's). Its live check sends nothing over http to `app.localhost`, so the script ends with an error, but setup is done: sign in at `http://app.localhost:4173/void`. For the sandbox, `npm run build:sandbox -- --watch` rebuilds on save; the API reads the files on each request, so a reload shows the change. `npm run dev` stays one host. `npm run lint` runs Biome and `npm run typecheck` checks all TypeScript projects.

The Playwright specs sit in one folder per group under `ui-tests/`. CI runs each group as its own job, and the `ui-tests` check passes only when every group passes:

- `navigation/` — tabs, keyboard, deep links, Back/Forward, captions, no page flash on a tab switch, and a camera that holds still after each flight.
- `motion/` — full-motion flights with bloom, frame pacing, and draw-call budgets.
- `devices/` — phone layouts and the no-WebGL fallback.
- `content/` — the contact form, the GitHub panel's forced-colors focus outlines, the visual baselines, and the real API behind the Vite proxy.
- `black-hole/` — the sun's collapse into the black hole and back, and `/void`.
- `sign-in/` — the sign-in form and the invite registration at `/void`: what opens and closes it (keys, the pill, the wordmark, tabs, the phone back button, Back/Forward, including Back from a phone section's open sheet), its title, layout, visibility, focus, forced-colors focus outlines, messages, and each `/api/auth/*` and `/api/me` reply (stubbed) through to the signed-in state.
- `production/` — the built bundle under `vercel.json`'s headers, including the registration's QR code (the `prod` Playwright project).
- `app-host/` — the site and sign-in hosts apart (`site.localhost` and `app.localhost` on one `vite preview`), against a test-only API with the real sign-in and sandbox gate over an in-memory database (`ui-tests/app-host/server.ts`, never deployed): the sun's collapse and the way out of `/void` play on the page they start on before the other host opens where they ended, old invite links reach the sign-in host, a signed-out visitor never gets the sandbox, the owner and a member land on it and sign out, the sandbox page's refusals and a failed Sign out, a registration's backup codes stay until Sign in, and each page's CSP (the `app-host` Playwright project). Each test gets its own member or invite from that API.

Run one group as CI does with `UI_GROUP=<folder> npm run test:ui`; outside `production/` and `app-host/` it skips the production builds. Put a new spec in the folder that fits it; a new folder also needs its name in the CI matrix (`tests/config/uiGroups.test.ts` checks both).

## API

The API exposes `GET /api/health`, `GET /api/age`, `GET /api/github`, `POST /api/contact`, and, on the sign-in host only, sign-in with invite registration under `/api/auth/*` plus `GET /api/me`.

- **Sign-in:** Better Auth with Postgres; password plus a TOTP or backup code, for the owner (`AUTH_OWNER_EMAIL`) and for members who registered with an invite from the owner's `npm run owner:invite`. `GET /api/me` returns 200 with the email and role (`owner` or `member`) only after both steps, and 503 while sign-in is not configured. The owner scripts (`npm run owner:*`) and `npm run db:migrate` ask in the terminal for any setting the shell doesn't export, with the database URL and `BETTER_AUTH_SECRET` hidden. Setup: [docs/owner-sign-in.md](docs/owner-sign-in.md).

- **Age:** configure `PROFILE_BIRTH_YEAR`, `PROFILE_BIRTH_MONTH`, and `PROFILE_TIME_ZONE` server-side. Only the computed age is returned; the browser caches it for one hour.
- **GitHub:** proxies the GitHub API with a one-hour server-side cache, CDN caching (`s-maxage`), a failure backoff, and stale data when a refresh fails. Without `GITHUB_TOKEN` it returns featured repositories only; with a token it also returns the real contribution calendar shown on the GitHub section. Use a fine-grained token with **no repository access** — a token that can read private repos would publish private-repo contribution counts in the public calendar. `GITHUB_USERNAME` defaults to `Gahyki`.
- **Contact:** delivery stays disabled until `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and `CONTACT_FROM` are configured server-side with a provider authorized to send from that address (`SMTP_SECURE=true` is optional; port 465 turns it on by itself). Messages deliver to the server-only `CONTACT_TO` (defaults to `contact@gahyki.com`). `VITE_PUBLIC_CONTACT_EMAIL` controls the public fallback address shown on the page and is intentionally exposed in the bundle. Never put private destinations or credentials in `VITE_` variables.

The API validates and size-limits JSON, restricts the contact form's browser origins (`APP_ORIGIN` is a comma-separated exact-origin allowlist; sign-in checks `BETTER_AUTH_URL`'s origin instead), uses security headers, and rate-limits contact submissions per IP (`CONTACT_RATE_LIMIT`, `CONTACT_RATE_LIMIT_WINDOW_MS`). `server/index.ts` binds `127.0.0.1` unless the platform sets `HOST`. `TRUST_PROXY_HOPS` defaults to `1` on Vercel (detected via the `VERCEL` env var) and is set to `1` in the Render configuration, so the contact rate limit uses the client IP forwarded by exactly one managed-host proxy (Better Auth's per-IP sign-in and registration limits read `X-Forwarded-For` themselves and ignore this setting); everywhere else it defaults to `0`. The contact rate limit is kept in memory per instance, so each Vercel Function instance (or container) counts on its own; it needs a shared store ([TODO.md](TODO.md)). Sign-in and registration limits are stored in Postgres. Use Node.js 26 for deployment.

## Deploy

The frontend and API deploy together on Vercel, one project for both hosts (`api/*.ts` are Vercel Functions). `vercel.json` splits by host: on `app.gahyki.com`, `/void` is the SPA, `/api/auth/*` and `/api/me` reach the API, the resume's paths redirect to `www`, and every other path goes to the sandbox gate in `api/index.ts`, which bundles `build/sandbox` (`includeFiles`). `www.gahyki.com` and any other host (a preview's, say) serve the SPA, with no sign-in API: `www` redirects `/void` to `app.gahyki.com/void`, and the others serve `/void` in place. Every file in `dist/` and every `api/*.ts` function answers on both hosts, so the sandbox's files never go in `dist/`, and a sandbox API goes behind the account check in `createApp`, never in a new `api/*.ts` file. `render.yaml` and the `Dockerfile` remain for a long-running container deployment of the API.
