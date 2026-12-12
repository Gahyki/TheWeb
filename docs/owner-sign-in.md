# Owner sign-in

One owner account, signed in with a password and then a TOTP or backup code. Better Auth runs inside the Express API (`/api/auth/*`), and its data lives in Postgres.

## Set up

1. **Database:** add a Postgres database (e.g. Neon Free from the Vercel Marketplace). Connect it to Production only: the Neon integration also selects Preview by default. It provides `DATABASE_URL` (pooled) and a direct URL. Set the direct URL as `DATABASE_URL_UNPOOLED` in your shell; if Vercel won't show it, copy it from the Neon Console (Connect, with connection pooling off).
2. **Secret:** generate one with `openssl rand -base64 32`. Save it in a password manager, then add it to Vercel as a Secret env var `BETTER_AUTH_SECRET`, for Production only. It encrypts the TOTP secret and backup codes, and `owner:create` needs exactly this value (step 5). If you lose your copy, sign-in keeps working, but set a new one (Recovery, step 2) before you run `owner:create` again.
3. **Settings (Vercel, Production only):** `BETTER_AUTH_URL` (the site origin, no path), `AUTH_OWNER_EMAIL`, `DATABASE_URL` with `sslmode=verify-full` (or `require`).
4. **Tables:** with `DATABASE_URL_UNPOOLED` in your shell, run `npm run db:migrate`. Load values with `read -rs NAME && export NAME` rather than typing them on the command line, so they stay out of your shell history. Do this before deploying with the settings above, or redeploy afterwards: an instance that saw the tables missing keeps failing until it restarts.
5. **Owner and TOTP:** with the same four values plus `DATABASE_URL_UNPOOLED` in your shell, run `npm run owner:create`. Use a long random password from your password manager. The script creates the account, prints the setup key for your authenticator app, checks one code, signs out every session, then prints 10 backup codes once. Use exactly the production secret: with a different one the script still succeeds, but production then can't read the TOTP secret or the backup codes. If it fails after accepting the code, setup isn't finished: follow **Recovery**. Do this before the site is reachable with sign-in on: until TOTP is set up, the password alone signs in.
6. **Rate limit:** in the Vercel project's Firewall, add a rate-limit rule on `/api/auth/sign-in/email`. Pick the limit yourself, then select Review Changes and Publish: an unpublished rule does nothing. Hobby allows one rate-limit rule per project.
7. **Redeploy and check:** redeploy production, because Vercel applies changed variables only to new deployments. `GET /api/auth/get-session` should then answer 200, which shows the settings were read; a 503 means production still runs without them. Then sign in once on production with a TOTP code, not a backup code (each works once). This is the step that shows Better Auth started and the database works: a 500 at `sign-in/email` means a start-up or database problem (look for "Sign-in failed to start." or "Unhandled API error." in the logs), not a wrong password. Until the `/void` form sends requests, that means calling `sign-in/email` and then `two-factor/verify-totp` directly. A wrong secret fails before any code is counted, so this check can't lock you out. If the code step fails, follow **Recovery**.

## What the browser can call

Only `POST sign-in/email`, `POST sign-out`, `GET get-session`, `POST two-factor/verify-totp` and `POST two-factor/verify-backup-code`; any other method gets 404. Without the session cookie, `get-session`, `sign-out` and `/api/me` don't reach the database; the code checks don't either unless they carry the two-factor cookie. Sign-in always does. Sign-up, 2FA setup or removal, and account changes return 404 over HTTP; they are script-only. "Trust this device" is refused.

## Limits to know

- Wrong passwords are only rate-limited (3 per 10 s per IP, plus the Firewall rule from Set up step 6). Wrong codes lock the code step for 15 minutes after 10 failures, but with the password, requests sent at the same time can go past the lock.
- A TOTP code can be reused for up to about a minute after it appears.
- Sessions last 7 days, and a `get-session` or code-step call that carries the cookie more than a day after the last refresh extends them again, with no hard end. `npm run owner:sign-out` (same settings as `owner:create`) ends every session, but leaves the password, TOTP and backup codes as they are, and a sign-in still waiting for its code can finish for up to 10 minutes. For a lost or stolen device, use **Recovery** below.
- Running out of Neon compute hours takes sign-in down, and running out of Vercel Active CPU takes the whole site down. Check both usage pages now and then.
- These and the other open gaps, with their planned fixes, are in [TODO.md](../TODO.md#owner-sign-in-follow-ups).

## Recovery

No reset script exists yet. Use this for a lost or stolen device, a lost authenticator, used-up backup codes, a leaked password, or a lost, leaked or possibly wrong secret.

A sign of a leaked password: wrong codes you didn't enter. Codes are only checked after a correct password, so if the code step says it is locked, or `select "failedVerificationCount", "lockedUntil" from "twoFactor";` shows failures you didn't make, someone has the password. Check before your next sign-in, because a correct code resets the count.

Run these with the Set up values and `DATABASE_URL_UNPOOLED` in your shell:

1. If the database URL leaked, reset the database password in the Neon Console. Make sure Vercel's `DATABASE_URL` and your `DATABASE_URL_UNPOOLED` use the new one, then redeploy.
2. If the secret is lost, leaked or might be wrong, make a new one (Set up, step 2). Replace the saved copy in your password manager and edit the existing Vercel variable, so only one secret exists. Redeploy production. Don't use Instant Rollback after this, because it brings the old secret back; fix forward with a new deployment.
3. Save the sign-in record, because the next step deletes it: `select "createdAt", "updatedAt", "ipAddress", "userAgent", "twoFactorVerified" from "session";` and `select "failedVerificationCount", "lockedUntil" from "twoFactor";`.
4. Run `delete from "user";` against the production database (Neon SQL Editor on the production branch, or `psql "${DATABASE_URL_UNPOOLED:?set it first}"`). This also deletes the owner's sessions, password and two-factor row.
5. Run `npm run owner:create` again (Set up, step 5) with a new password. The site can stay up: with a new password, only you can sign in while it runs. Delete the old entry from your authenticator app and throw away the old backup codes. If a run fails, delete that run's entry too, because each run makes a new key.
6. Check that `select email, "twoFactorEnabled" from "user";` shows the owner email and `true`, then sign in once on production (Set up, step 7).

## Schema changes

After a Better Auth upgrade or an options change, run `npm run db:generate` against an empty database (or a database at the current schema, for just the difference), save the output as the next `db/migrations/NNNN_*.sql`, and apply it with `npm run db:migrate` before deploying the code that needs it. `tests/authSchema.test.ts` fails if the committed SQL misses a table or column.

To test against a real Postgres, point `TEST_DATABASE_URL` at an empty local database and run `npm test`.
