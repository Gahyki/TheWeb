# Owner sign-in

One owner account, signed in with a password and then a TOTP or backup code. Better Auth runs inside the Express API (`/api/auth/*`), and its data lives in Postgres.

## Set up

1. **Database:** add a Postgres database (e.g. Neon Free from the Vercel Marketplace). Connect it to Production only: the Neon integration also selects Preview by default. It provides `DATABASE_URL` (pooled) and a direct URL. Set the direct URL as `DATABASE_URL_UNPOOLED` in your shell; if Vercel won't show it, copy it from the Neon Console (Connect, with connection pooling off).
2. **Secret:** generate one with `openssl rand -base64 32`. Save it in a password manager, then add it to Vercel as a Secret env var `BETTER_AUTH_SECRET`, for Production only. It encrypts the TOTP secret and backup codes, and `owner:create` needs exactly this value (step 5). If you lose your copy, sign-in keeps working, but set a new one (Recovery, step 2) before you run `owner:reset`.
3. **Settings (Vercel, Production only):** `BETTER_AUTH_URL` (the site origin, no path), `AUTH_OWNER_EMAIL`, `DATABASE_URL` with `sslmode=verify-full` (or `require`).
4. **Tables:** with `DATABASE_URL_UNPOOLED` in your shell, run `npm run db:migrate`. Load values with `read -rs NAME && export NAME` rather than typing them on the command line, so they stay out of your shell history. Do this before deploying with the settings above, or redeploy afterwards: an instance that saw the tables missing keeps failing until it restarts.
5. **Owner and TOTP:** with the same four values plus `DATABASE_URL_UNPOOLED` in your shell, run `npm run owner:create`. Use a long random password from your password manager. The script creates the account, prints the setup key for your authenticator app, checks a code from it (3 tries), signs out every session, then prints 10 backup codes once. Use exactly the production secret: with a different one the script still succeeds, but production then can't read the TOTP secret or the backup codes. If it fails after accepting the code, setup isn't finished: follow **Recovery**. Do this before the site is reachable with sign-in on: until TOTP is set up, the password alone signs in.
6. **Rate limit:** in the Vercel project's Firewall, add a rate-limit rule on `/api/auth/sign-in/email`. Pick the limit yourself, then select Review Changes and Publish: an unpublished rule does nothing. Hobby allows one rate-limit rule per project.
7. **Redeploy and check:** redeploy production, because Vercel applies changed variables only to new deployments. `GET /api/auth/get-session` should then answer 200, which shows the settings were read; a 503 means production still runs without them. Then sign in once on production at `/void` with a TOTP code, not a backup code (each works once). `/void` needs WebGL: without it, it shows the plain overview and no form. This is the step that shows Better Auth started and the database works. A wrong secret fails before any code is counted, so this check can't lock you out. If the form refuses:
   - "Sign-in is unavailable.": check Vercel's runtime logs. "Sign-in failed to start." or "Unhandled API error." means a start-up or database problem, not a wrong password. `invalid tag` at the code step means the secret is wrong: follow **Recovery**. `Invalid origin:` means the page's origin is neither `BETTER_AUTH_URL` nor in `APP_ORIGIN` (`www` vs apex, say): open `/void` at `BETTER_AUTH_URL`.
   - "This account is not allowed here." after a correct password and code: the account's email isn't Vercel's `AUTH_OWNER_EMAIL`, since `owner:create` uses your shell's. Fix Vercel's and redeploy, or change the account's email to Vercel's with `update "user" set email = 'you@example.com';` (in lowercase).
   - "Wrong code.": a typo, or an entry from an earlier `owner:create` or `owner:reset` run. Retype, or use the entry you added last.
   - "Two-factor sign-in isn't set up for this account." right after the password: `owner:create` or `owner:reset` stopped before it accepted a code. Run `npm run owner:create`.

## What the browser can call

Only `POST sign-in/email`, `POST sign-out`, `GET get-session`, `POST two-factor/verify-totp` and `POST two-factor/verify-backup-code`; any other method gets 404. Without the session cookie, `get-session`, `sign-out` and `/api/me` don't reach the database; the code checks don't either unless they carry the two-factor cookie. Sign-in always does. Sign-up, 2FA setup or removal, and account changes return 404 over HTTP; they are script-only. "Trust this device" is refused.

## Limits to know

- Wrong passwords are only rate-limited (3 per 10 s per IP, plus the Firewall rule from Set up step 6). Wrong codes lock the code step for 15 minutes after 10 failures, but with the password, requests sent at the same time can go past the lock.
- All clients together get 20 sign-in requests a minute and 40 an hour (clock hours, UTC). They are counted before the per-IP limit. Past either cap, sign-in answers 429 until the minute or the hour ends. This keeps password checks well under Hobby's CPU allowance.
- A flood, even from one client, can use up the hour's count and block sign-in until the hour ends. Once the flood stops, you can sign in sooner by clearing the hour's count with `delete from "rateLimit" where key like 'global|/sign-in/email|hour|%';`. Refused requests still run the function, so only the Firewall rule keeps a flood from using CPU.
- A TOTP code can be reused for up to about a minute after it appears.
- A signed-in session ends 24 hours after sign-in, and nothing extends it. `npm run owner:sign-out` (same settings as `owner:create`) ends every session, but leaves the password, TOTP and backup codes as they are, and a sign-in still waiting for its code can finish for up to 10 minutes. For a lost or stolen device, use **Recovery** below.
- Running out of Neon compute hours takes sign-in down, and running out of Vercel Active CPU takes the whole site down. Check both usage pages now and then.
- These and the other open gaps, with their planned fixes, are in [TODO.md](../TODO.md#owner-sign-in-follow-ups).

## Sign-in log

The `authEvent` table keeps the sign-in log for 90 days. Each `sign-in/email` answer except a 429 gets its own row, and so does each code check that got past the password or carried a live session (a correct or wrong code): time, IP, user agent, path, status and error code. A pending sign-in allows 5 wrong codes and refuses the 6th, so one password step adds at most 6 such rows. Other answers on these three paths, such as 429s (the sign-in budget's and a locked code step's too) or a code check with a stale cookie, are counted: one row per client, path, status, error code and clock hour, with a count. An IPv6 client is its /64, as in Better Auth's limiter. At most 50 such rows are added each hour; after that, clients share one row per path, status, error code and hour, with no IP or user agent. `get-session` and `sign-out` aren't logged, nor are requests refused by the API's first checks (a code check with neither sign-in cookie, a wrong method or content type, bad JSON). The table has no link to the user, so **Recovery** keeps it. If a write fails, the answer and any email still go out, and the logs show "Sign-in log write failed.".

Read it with `select "createdAt", "ipAddress", "userAgent", "path", "status", "code", "count" from "authEvent" order by "createdAt" desc limit 50;`.

With the contact SMTP settings in place, `CONTACT_TO` gets an "Owner sign-in" email for each correct code, and a "Wrong sign-in code" email for the first wrong or locked-out code in each clock hour (UTC); later ones that hour are only in the log. A correct password on its own sends no email. The answer waits up to 3 seconds for the email; if it takes longer, the logs show "Sign-in alert still sending after 3 s." and the email may be lost. A failed email doesn't fail the sign-in; the logs show "Sign-in alert failed.". If it was a "Wrong sign-in code" email, the next wrong code that hour tries again. A "Wrong sign-in code" email you didn't cause means someone has the password or a live session: follow **Recovery**.

## Recovery

Use this for a lost or stolen device, a lost authenticator, used-up backup codes, a leaked password, or a lost, leaked or possibly wrong secret.

A sign of a leaked password: wrong codes you didn't enter. Codes are only checked after a correct password, so if a code you send gets "Too many wrong codes. Sign-in is locked for up to 15 minutes." and you didn't enter 10 wrong codes, `select "failedVerificationCount", "lockedUntil" from "twoFactor";` shows failures you didn't make, or the [sign-in log](#sign-in-log) has wrong or locked-out codes you didn't send, someone has the password. A `sign-in/email` 200 in the log that you didn't make means the same, even with no code after it. Check `twoFactor` before your next sign-in, because a correct code resets its count; the sign-in log keeps them for 90 days.

Run these with the Set up values and `DATABASE_URL_UNPOOLED` in your shell:

1. If the database URL leaked, reset the database password in the Neon Console. Make sure Vercel's `DATABASE_URL` and your `DATABASE_URL_UNPOOLED` use the new one, then redeploy.
2. If the secret is lost, leaked or might be wrong, make a new one (Set up, step 2). Replace the saved copy in your password manager and edit the existing Vercel variable, so only one secret exists. Redeploy production. Don't use Instant Rollback after this, because it brings the old secret back; fix forward with a new deployment.
3. Run `npm run owner:reset`, with exactly the production secret (the new one, after step 2). If that secret can't read the current TOTP secret, the reset asks you to type `rotated`. Type it only after step 2: any other answer stops the reset with nothing changed, so you can fix the secret. A new secret can't be checked this way. If it isn't Vercel's, the reset still succeeds, but production then can't read the new TOTP secret or backup codes, so sign-in stops working until you run the reset again with the right one. The reset prints the sign-in record (save it: the reset deletes it) and the database host, and asks you to type the owner email. Then it asks for a new password and refuses the current one. If the record changed while you typed, it prints it again. It deletes the owner with their sessions, password and two-factor row, and sets the account up again the way `owner:create` does. The site can stay up: with a new password, only you can sign in while it runs. If it stops, run `npm run owner:create` to finish. If that fails, run `npm run owner:reset` again with another new password.
4. Delete the old entry from your authenticator app: each entry's name includes its setup time (UTC, like `2026-12-14T1530Z`), and the old one has an earlier time, or none. Throw away the old backup codes. If a run fails, delete that run's entry too, because each run makes a new key.
5. Sign in once on production (Set up, step 7).

## Schema changes

After a Better Auth upgrade or an options change, generate the next migration from a database at the current schema, such as a local one. Set both `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to it (`db:migrate` reads `DATABASE_URL_UNPOOLED` first, `db:generate` reads only `DATABASE_URL`), then run `npm run db:migrate` and `npm run db:generate`. The second prints only what is missing. Save that as the next `db/migrations/NNNN_*.sql`, and apply it to production with `npm run db:migrate` (Set up, step 4) before deploying the code that needs it. Don't generate against an empty database: that prints the whole schema again, which fails on a database that already has the tables. `tests/authSchema.test.ts` fails if the committed SQL misses a table or column.

To test against a real Postgres, point `TEST_DATABASE_URL` at an empty local database and run `npm test`. CI does this on every PR.

## Library updates

Dependabot opens Better Auth (`better-auth`, `@better-auth/*`) and `pg` minor and patch updates as one `auth` PR, and nothing merges it on its own. CI runs the Postgres suite on it, which checks that sign-in and the code-step lock still work. But most numbers in **Limits to know** are library defaults that no test pins, and no test covers the TLS connection to Neon. Before merging, read the release notes for changes to those. If the schema test fails, add a migration on that branch (**Schema changes**).
