# TODO

## Deploy frontend and API

- [ ] Replace in-memory rate limiting with a shared store (e.g. Upstash Redis) before relying on limits across Vercel Function instances — per-instance buckets let a determined sender exceed the contact cap by forcing instance churn.
- [ ] Create the alternate Render service from `render.yaml` only if a long-running backend is preferred.
- [ ] Deploy a preview and verify navigation and camera transitions, health, age, and GitHub endpoints, contact validation, delivery failures, and successful email delivery.
- [ ] Promote to production, verify logs and rate limits, and document how to rotate SMTP credentials.

## Owner sign-in follow-ups

Gaps found in a review of the owner sign-in server (#26). Test-only gaps are not listed here.

### Do first

- [ ] **Give sessions a hard end.** A session lasts 7 days. The first `get-session` call more than a day after the last refresh resets it to 7 days from that call. So a stolen browser that calls `get-session` at least once a week stays signed in until `owner:sign-out` is run. Fix: `/api/me` refuses a session more than N hours after its `createdAt` (e.g. 24 h).
- [ ] **Add a reset script.** No script changes the password, resets TOTP or makes new backup codes, and `owner:create` refuses once TOTP is on. `owner:sign-out` deletes sessions only: the password, the TOTP secret, the backup codes and any pending code step (10 minutes) all stay. So someone with the password and the authenticator signs straight back in. Fix: an `owner:reset` that sets a new password, sets `twoFactorEnabled` to false, deletes the two-factor row, the sessions and the pending code steps, then runs enrollment again. Until then, see **Recovery** in [docs/owner-sign-in.md](docs/owner-sign-in.md).
- [ ] **Log sign-ins and alert the owner.** Better Auth only logs "Invalid password" or "User not found", with no IP. Nothing keeps a lasting record of a correct password, a wrong code, a lockout or a finished sign-in. Vercel Hobby keeps runtime logs (path, status, user agent) for only 1 hour, and a session row's IP and user agent go when the session is deleted. Fix: an auth event table (time, IP, user agent, path, outcome) written from `hooks.after` and pruned after about 90 days. Rate-limit 429s never reach the hooks, so record those on the Express side. Email the owner (the contact SMTP) on each finished sign-in and on a wrong code after a correct password.
- [ ] **Keep cookieless requests off the database.** Better Auth's rate limiter reads and writes Postgres on every `/api/auth` request that passes our pre-filter, even a `get-session` with no cookie, which needs no database otherwise. Steady traffic keeps Neon awake. Neon Free has 100 CU-hours a month and suspends the database when they run out, so sign-in would be down until the next month. Fix: the `/api/auth` pre-filter answers `get-session` with `null` when no session cookie is sent. Sign-in POSTs still wake the database, so watch Neon usage.
- [ ] **Pin the code-step limits.** Today a pending sign-in lasts 10 minutes, works once and allows 5 wrong codes, and 10 wrong codes in a row lock the code step for 15 minutes. These are library defaults, so an upgrade can change them. Fix: set `twoFactorCookieMaxAge: 600` and `accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 900 }` in `twoFactor({...})`. The 5 per pending sign-in is fixed in the library.
- [ ] **Review auth library updates by hand.** Dependabot's `minor-and-patch` group covers every package, including `better-auth` and `pg`, and `dependabot-automerge.yml` merges it once CI passes. CI does not run the Postgres tests. Fix: move `better-auth` and `pg` into their own group, which the auto-merge skips.

### Smaller

- [ ] **Refuse `BETTER_AUTH_SECRETS`.** Better Auth reads `BETTER_AUTH_SECRETS` from the environment on its own and uses it ahead of `BETTER_AUTH_SECRET`. It only warns if the value is weak, and our length and example-value checks never see it. Fix: `parseAuthConfig` refuses it, or checks it the same way and passes `secrets` explicitly.
- [ ] **Catch a wrong secret at setup.** `owner:create` encrypts and checks the TOTP secret with whatever `BETTER_AUTH_SECRET` is in the shell. A mistyped secret still succeeds, and then production can't read the TOTP secret or the backup codes. Fix: finish setup with one real sign-in on production, and reset if it fails.
- [ ] **Stop old sessions from checking codes.** If `owner:create` stops after turning TOTP on but before signing everyone out, an older password-only session can send codes to `verify-totp`. That path doesn't count wrong codes. The session still can't reach `/api/me`, but its code checks skip the wrong-code count and the lockout. Fix: in `hooks.before`, refuse `/two-factor/verify-*` when the request already has a session.
- [ ] **Make a failed sign-out fail.** If deleting the session fails, Better Auth logs the error, clears the cookie and answers 200, but the session row stays valid. Fix: an after-hook on `/sign-out` that checks the session is gone, else 503.
- [ ] **Match the `/api/auth` prefix exactly.** Express sends `/API/AUTH/...` through the `/api/auth` filter, which checks only `request.path`. So Better Auth stores a rate-limit row, then answers 404. Vercel may never route this, since the rewrite is lower-case. Fix: also require `request.baseUrl === "/api/auth"`.
- [ ] **Refuse cross-site GETs.** Better Auth skips its Origin check on GETs, and `/api/me` has none, so a cross-site GET to `get-session` or `/api/me` with the cookie gets 200. Low risk: there are no CORS headers, and SameSite=Lax keeps the cookie off cross-site fetches. At worst a cross-site link refreshes the session. Fix: refuse `Sec-Fetch-Site: cross-site` on those two GETs.
- [ ] **Trust `X-Forwarded-For` only on Vercel.** No `trustedProxies` is set, so Better Auth uses the header whenever it holds a single address. That is safe on Vercel, which overwrites the header. On another host, the header can be faked if it reaches the app unchanged (for example Docker with no proxy in front). Behind a proxy that appends to it, every client shares one bucket. Fix: refuse the auth settings off Vercel, or set `advanced.ipAddress.trustedProxies` to the proxy's IP ranges (it takes addresses, not a hop count like `TRUST_PROXY_HOPS`).
- [ ] **Hash passwords harder.** scrypt runs with N=16384, r=16, p=1, about 2.5–4× below the OWASP minimum. Low risk: the TOTP secret is encrypted with the app secret, so a leaked database plus a cracked password still doesn't pass the code step. Fix: a custom `password.hash`/`verify` with stronger settings and versioned hashes, or a long random password.
- [ ] **Limit password guesses per account.** Today they are limited per IP only, plus the Firewall rule. Fix: slow down the password step after N wrong passwords in a row. A hard lock would let anyone lock the owner out.
- [ ] **Don't trim the password in `owner:create`.** Hidden answers are trimmed before hashing, but sign-in doesn't trim. There is no common-password check either. Fix: don't trim hidden answers, and optionally check a small common-password list.
- [ ] **Fix the session hook's null check.** `context !== null` misses `undefined`, which the hook gets outside an endpoint. It fails safe (it throws). Fix: `context?.path`.
- [ ] **Cap password checks across all IPs.** Each check runs scrypt (about 85 ms on a dev box), even for an unknown email. Vercel Hobby includes 4 hours of active CPU a month, and going over pauses the whole site (every deployment answers 503). The per-IP limit doesn't cap the total. Fix: a global cap stored in one database row, and watch usage. The uncached `/api/health` and `/api/age` also count toward Hobby's invocation limit.

### Already planned for the hardening PR

- [ ] Refuse a TOTP code that was already used in its time window.
- [ ] A global budget for wrong codes. Today, with the password, requests sent at the same time can go past the 10-failure lock.
- [ ] A least-privilege database role.
