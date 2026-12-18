# Deployment

The frontend and API deploy together on Vercel as two services (see [Deploy](../README.md#deploy) in the README). This page covers the alternate: the api service's image on its own, for a long-running container, with the frontend still on Vercel.

The image (`backend/Dockerfile`, built from the repository root) holds the Kotlin server as a native executable, plus the gate's files: the landing (`dist/index.html`) and the sandbox build (`build/sandbox`). It runs as the distroless `nonroot` user with `HOST=0.0.0.0`, `PORT=8080` and `LANG=C.UTF-8`, and its health check runs `/app/theweb health`, which asks `/api/health` on that port.

## Local container

1. Copy `.env.example` to `.env`.
2. Set the profile values and SMTP values needed for local testing.
3. Start the API:

   ```sh
   docker compose up --build
   ```

4. Verify the health endpoint:

   ```sh
   curl http://127.0.0.1:3001/api/health
   ```

`compose.yaml` publishes the container's port 8080 on `127.0.0.1:3001` only. The server in the container never reads `.env` itself (`HOST` isn't loopback there); compose passes its values in. Without the four sign-in settings, `GET /` and any other page outside `/api` answer 503 "Sign-in is unavailable."; `/api/health` still answers 200. During local Vite development, the existing proxy sends `/api` requests to port `3001`. Set `VITE_API_BASE_URL` to the deployed API origin when running the frontend against a remote container (not on Vercel, whose build refuses it). Sign-in doesn't follow it: `/api/auth/*` and `/api/me` always go to the page's own origin, so in development they still reach port `3001` through the proxy. The API sends no CORS headers yet, so the browser blocks calls to a separate API origin until the API sends them for the frontend origin. The Vercel deploy and `vite preview` also send the CSP in `vercel.json`, whose `connect-src` allows only `'self'` (and, on `www`, `app`'s `/sign-in` and `/assets/`; on `app`, `www`), so add the API origin to each host's CSP there, to `siteCsp` in `contract/app.json`, and in `tests/config/vercelConfig.test.ts` too.

## Production container

Build and run the image with a secret environment file supplied by the host:

```sh
docker build -f backend/Dockerfile -t theweb-api .
docker run --env-file .env.production \
  -p 127.0.0.1:3001:8080 \
  theweb-api
```

Do not copy `.env.production` into the image or commit it. Do not set `HOST` in `.env.production`: an env-file value overrides the image's `HOST`, and a loopback value makes the published port unreachable while the health check still passes. Values must be UTF-8: the executable reads them as UTF-8 whatever the container's locale (native-image ran under `C.UTF-8`), and refuses one that doesn't decode.

The published port, not the in-container bind, decides who can reach the API. The container serves plain HTTP and the Vercel frontend is served over HTTPS, so browsers must reach the API through a TLS-terminating reverse proxy. The command above publishes on `127.0.0.1` only, for a proxy running on the same host. If the proxy runs on a different machine, publish on the host's private interface (`-p <private-ip>:3001:8080`) rather than a bare `-p 3001:8080`, which listens on every host interface, including public ones.

Required production settings are documented in `.env.example`. Set:

- `APP_ORIGIN` to the exact Vercel origin.
- `TRUST_PROXY_HOPS=1` when the container is directly behind one managed hosting proxy; with `0`, the connecting address is the client's.
- `ALLOWED_HOSTS` if the proxy sends a `Host` other than the hosts of `BETTER_AUTH_URL` and `APP_ORIGIN`.
- `PROFILE_BIRTH_YEAR`, `PROFILE_BIRTH_MONTH`, and `PROFILE_TIME_ZONE`.
- The server-only SMTP settings and `CONTACT_TO`.

The contact form's rate limiter is process-local: multiple containers do not share its counters, so run one API instance until a shared store is added. Sign-in and registration limits are kept in Postgres, so containers on the same database share them.

## Render

`render.yaml` provisions the API as a Docker web service using `backend/Dockerfile`, with `PORT=8080` and `TRUST_PROXY_HOPS=1`. Create a Render Blueprint from the repository, configure the `sync: false` values in the Render dashboard, and verify `/api/health` after deployment.
