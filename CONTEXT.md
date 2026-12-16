# Assistant Context

## Engineering preferences
- Work engineer-to-engineer and keep answers concise.
- Ask clarifying questions when requirements are ambiguous.
- Ask for explicit permission before changing code.
- Prefer small, focused changes and Markdown documentation.
- If asked for the assistant's name, reply: `GitHub Copilot`.

## Project
- This repository is Jason Kim's personal website: an immersive 3D solar system built with React, TypeScript, Vite, React Three Fiber, GSAP, zustand, and Tailwind CSS. Five celestial bodies are site sections (Earth=Home, Saturn=Experience, Jupiter=How I Think, Mars=GitHub, Sun=Contact); Mercury, Venus, Uranus and Neptune are non-interactive scenery; navigation is by tabs, the keyboard and scrolling between sections, and no body is clickable, except a hidden sign-in for the owner and invited members: clicking the sun on /system collapses it into a black hole, then app.gahyki.com/void opens with the hole formed beside the sign-in. Signed in, the owner and members land on a private sandbox at app.gahyki.com/ (the owner's experiments, unrelated to the resume); www.gahyki.com stays the public resume. One Vercel project serves both hosts, split by host in vercel.json.
- An Express API in `server/` (deployed as Vercel Functions in `api/`) provides health, age, GitHub-proxy, SMTP-backed contact, sign-in and invite registration (`/api/auth/*`) and `/api/me` endpoints, plus the sandbox gate. Keep SMTP credentials and `GITHUB_TOKEN` server-side in the ignored `.env` file; never expose or commit secrets.
- Run `npm install` to install dependencies, `npm run dev` for local development, and `npm run build` to verify a production build.
- Code layout: 3D scene in `src/scene/` (config.ts is the single source of celestial data; CameraDirector.tsx owns all transitions, using the framing helpers in cameraMath.ts; Scene.tsx owns the canvas and render loop), HTML overlay in `src/ui/` with one component per section in `src/ui/panels/` (desktop) and the phone's per-section overlays and sheets, plus its tab bar, in `src/ui/mobile/`, the sign-in and invite registration in `src/ui/signIn/`, shared state in `src/state/store.ts`, URL mapping in `src/router.ts`, the host pairs in `src/hosts.ts`, moving between the hosts in `src/crossHost.ts` (its `#arrived=` fragment in `src/handOffMarker.ts`), profile and career content in `src/data/siteContent.ts`. The sandbox is `sandbox/` (its own Vite build into `build/sandbox`, never `dist/`), served only after the account check by `server/sandbox.ts`.
- Visual language: pure black background, delicate glowing white/cyan wireframe line work, no solid meshes except the black hole's unlit black event horizon, which hides what lies behind it. Err toward restraint — dimmer and thinner over brighter.
- Keep career details high-level and only include information provided by Jason; do not invent accomplishments, employers, statistics, or personal details.