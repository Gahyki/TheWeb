# Owner sign-in

One owner account, signed in with a password and then a TOTP or backup code. Better Auth runs inside the Express API (`/api/auth/*`), and its data lives in Postgres.

## Set up

1. **Database:** add a Postgres database (e.g. Neon Free from the Vercel Marketplace). Connect it to Production only: the Neon integration also selects Preview by default. It provides `DATABASE_URL` (pooled) and a direct URL; set that as `DATABASE_URL_UNPOOLED` locally.
2. **Secret:** generate one with `openssl rand -base64 32`. Save it in a password manager, then add it to Vercel as a Secret env var `BETTER_AUTH_SECRET`, for Production only. It encrypts the TOTP secret and backup codes, so losing it locks the owner out.
3. **Settings (Vercel, Production only):** `BETTER_AUTH_URL` (the site origin, no path), `AUTH_OWNER_EMAIL`, `DATABASE_URL` with `sslmode=verify-full` (or `require`). Keep previews off the production database.
4. **Tables:** `DATABASE_URL_UNPOOLED=… npm run db:migrate`. Do this before deploying with the settings above, or redeploy afterwards: an instance that saw the tables missing keeps failing until it restarts.
5. **Owner and TOTP:** with the same four values plus `DATABASE_URL_UNPOOLED` in your shell, run `npm run owner:create`. Use exactly the production secret: with a different one the script still succeeds, but production then can't read the TOTP secret or the backup codes. It creates the account, prints the setup key for your authenticator app, checks one code, signs out every session, then prints 10 backup codes once. Do this before the site is reachable with sign-in on: until TOTP is set up, the password alone signs in.
6. **Rate limit:** in the Vercel project's Firewall, add a rate-limit rule on `/api/auth/sign-in/email`. Pick the limit yourself.

## What the browser can call

Only `sign-in/email`, `sign-out`, `get-session`, `two-factor/verify-totp` and `two-factor/verify-backup-code`. Sign-up, 2FA setup or removal, and account changes return 404 over HTTP; they are script-only. "Trust this device" is refused.

## Limits to know

- Wrong passwords are only rate-limited (3 per 10 s per IP). Wrong codes lock the code step for 15 minutes after 10 failures, but with the password, requests sent at the same time can go past the lock.
- A TOTP code can be reused within its time window.
- Sessions last 7 days, and a `get-session` call more than a day after the last refresh extends them again, with no hard end. `npm run owner:sign-out` (same settings as `owner:create`) ends every session, but leaves the password, TOTP and backup codes as they are. For a lost or stolen device, use **Recovery** below.
- Other open gaps and their planned fixes are in [TODO.md](../TODO.md#owner-sign-in-follow-ups).

## Recovery

No reset script exists yet. For a lost authenticator, used-up backup codes, a leaked password, or a lost or wrong secret:

1. If the secret is lost or leaked, make a new one (Set up, step 2) and redeploy production so it uses it.
2. Run `delete from "user";` against the database (Neon SQL Editor, or `psql "$DATABASE_URL_UNPOOLED"`). This also deletes the owner's sessions, password and two-factor row.
3. Run `npm run owner:create` again (Set up, step 5).

## Schema changes

After a Better Auth upgrade or an options change, run `npm run db:generate` against an empty database (or a database at the current schema, for just the difference), save the output as the next `db/migrations/NNNN_*.sql`, and apply it with `npm run db:migrate` before deploying the code that needs it. `tests/authSchema.test.ts` fails if the committed SQL misses a table or column.

To test against a real Postgres, point `TEST_DATABASE_URL` at an empty local database and run `npm test`.
