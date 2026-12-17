import { readdir } from "node:fs/promises";
import { isAPIError } from "better-auth/api";
import { Pool } from "pg";
import type { AuthConfig } from "../server/authConfig.js";
import type { Auth } from "../server/betterAuth.js";
import { setupKeyOf } from "../server/registrationContract.js";
import { decryptTotpSecret } from "../server/totpSecret.js";
import { cantSend, type LiveCheckOptions, reportLiveCheck, type SiteConfig } from "./liveCheck.js";

export type Enrollment = { userId: string; headers: Headers; totpURI: string; backupCodes: string[] };

/** The prompts the owner scripts use; the scripts pass the terminal ones. */
export type Prompts = {
  say: (text: string) => void;
  ask: (question: string, hidden?: boolean) => Promise<string>;
  askNewPassword: (label: string) => Promise<string>;
  /** Draws the otpauth:// URI as a QR code, where the output can show one. */
  showQr?: (uri: string) => void;
};

/** Session cookies from a server-side auth call, as a request Cookie header. */
function cookieHeader(responseHeaders: Headers) {
  const cookies = responseHeaders
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter((pair) => !pair.endsWith("="));
  return new Headers({ cookie: cookies.join("; ") });
}

const TO_MIGRATE = "The database is missing a migration; run npm run db:migrate.";

/** db/migrations/*.sql that a Postgres database's "schemaMigration" doesn't list; none without that table. */
async function unappliedMigrations(database: unknown) {
  if (!(database instanceof Pool)) {
    return [];
  }
  let applied: Set<string>;
  try {
    applied = new Set((await database.query<{ name: string }>('select "name" from "schemaMigration"')).rows.map((row) => row.name));
  } catch (error) {
    if ((error as { code?: unknown }).code === "42P01") {
      return [];
    }
    throw error;
  }
  const files = await readdir(new URL("../db/migrations/", import.meta.url));
  return files.filter((name) => name.endsWith(".sql") && !applied.has(name)).sort();
}

/** The auth context, once the database has the schema this code expects. */
async function checkedContext(auth: Auth) {
  const context = await auth.$context;
  try {
    await context.explicitSchemaCheck?.();
  } catch (error) {
    if (error instanceof Error && (error as { code?: unknown }).code === "SCHEMA_MISMATCH") {
      // Better Auth's own help names its CLI, not this repo's migrations.
      const [found] = error.message.split("\n\n  help:");
      throw new Error(`${TO_MIGRATE}\n\n${found}`);
    }
    throw error;
  }
  // Better Auth's check sees only tables and columns, not a migration like 0004 that changes a check.
  const missing = await unappliedMigrations(context.options.database);
  if (missing.length > 0) {
    throw new Error(`${TO_MIGRATE}\n\nNot applied yet: ${missing.join(", ")}.`);
  }
  return context;
}

/** Throws unless the schema is current and `password` fits the length rules. */
async function checkSchemaAndPassword(auth: Auth, password: string) {
  const context = await checkedContext(auth);
  const { minPasswordLength, maxPasswordLength } = context.password.config;
  if (password.length < minPasswordLength || password.length > maxPasswordLength) {
    throw new Error(`The password must be ${minPasswordLength}–${maxPasswordLength} characters.`);
  }
}

const isOwner = (user: object) => (user as { role?: unknown }).role === "owner";
// Owner scripts name the account "Owner"; registration names the others after their role, "Member" or "Premium".
const notOwnerMessage = (email: string, user: { name?: unknown; role?: unknown }, fix: string) =>
  user.name === "Owner"
    ? `${email} is a member account, made by an owner script from before invites. To make it the owner again, see Set up step 4 in docs/owner-sign-in.md.`
    : `${email} is a ${user.role === "premium" ? "premium" : "member"} account, not the owner's. ${fix}`;

/** Up to `limit` accounts with the owner role. */
const listOwners = (context: Awaited<Auth["$context"]>, limit: number) =>
  context.internalAdapter.listUsers(limit, 0, undefined, [{ field: "role", value: "owner" }]);

/** The one owner account's email, for a script run without AUTH_OWNER_EMAIL. */
export async function ownerEmailOf(auth: Auth) {
  const [only, another] = await listOwners(await checkedContext(auth), 2);
  if (!only) {
    throw new Error("No account has the owner role yet. Run npm run owner:create.");
  }
  if (another) {
    throw new Error("More than one account has the owner role.");
  }
  return only.email;
}

/** Creates the owner with a password. Sign-ups are off, so this goes around the HTTP route. */
export async function createOwner(auth: Auth, email: string, password: string) {
  await checkSchemaAndPassword(auth, password);
  const context = await auth.$context;
  const [owner] = await listOwners(context, 1);
  if (owner) {
    throw new Error(`An account already exists for the owner: ${owner.email}.`);
  }
  if (await context.internalAdapter.findUserByEmail(email)) {
    throw new Error(`An account already exists for ${email}.`);
  }
  const hash = await context.password.hash(password);
  const user = await context.internalAdapter.createUser(
    { email, name: "Owner", emailVerified: true, role: "owner" },
    { method: "email-password" },
  );
  try {
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: hash,
    });
  } catch (error) {
    await context.internalAdapter.deleteUser(user.id);
    throw error;
  }
  return user;
}

/**
 * Runs owner:create up to TOTP setup: creates the owner, or asks the password
 * of one without TOTP yet. Returns the password. `emailFromShell` is false
 * when the owner typed the email.
 */
export async function createOwnerIfMissing(auth: Auth, email: string, prompts: Prompts, emailFromShell = true) {
  const context = await checkedContext(auth);
  const existing = await context.internalAdapter.findUserByEmail(email);
  if (existing && !isOwner(existing.user)) {
    const fix = emailFromShell
      ? "Run unset AUTH_OWNER_EMAIL, then run npm run owner:create again and type the owner's email."
      : "Run npm run owner:create again and type the owner's email.";
    throw new Error(notOwnerMessage(email, existing.user, fix));
  }
  if ((existing?.user as { twoFactorEnabled?: boolean | null } | undefined)?.twoFactorEnabled) {
    throw new Error(`Two-factor sign-in is already set up for ${email}. To start over, run npm run owner:reset.`);
  }
  if (existing) {
    return prompts.ask(`Password for ${email}: `, true);
  }
  const password = await prompts.askNewPassword(`Password for ${email}`);
  await createOwner(auth, email, password);
  prompts.say("Account created.");
  return password;
}

/** Signs in with the password and starts TOTP setup: returns the otpauth:// URI and backup codes. */
export async function beginTotpEnrollment(auth: Auth, email: string, password: string): Promise<Enrollment> {
  const { user } = await requireOwner(auth, email);
  if ((user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled) {
    throw new Error("Two-factor sign-in is already set up for this account. To start over, run npm run owner:reset.");
  }
  const signIn = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  const headers = cookieHeader(signIn.headers);
  const enabled = await auth.api.enableTwoFactor({ headers, body: { password, method: "totp" } });
  if (enabled.method !== "totp") {
    throw new Error("Expected a TOTP setup.");
  }
  return { userId: user.id, headers, totpURI: enabled.totpURI, backupCodes: enabled.backupCodes };
}

/**
 * Confirms the first code, then signs out every session: any session made
 * before TOTP was on never passed it, and could otherwise re-enroll 2FA.
 * A wrong code asks again, up to 3 tries; with the setup session it isn't counted.
 */
export async function finishTotpEnrollment(
  auth: Auth,
  enrollment: Enrollment,
  nextCode: (retry: boolean) => string | Promise<string>,
) {
  for (let tries = 1; ; tries += 1) {
    try {
      await auth.api.verifyTOTP({ headers: enrollment.headers, body: { code: await nextCode(tries > 1) } });
      break;
    } catch (error) {
      if (tries === 3 || !isAPIError(error) || error.body?.code !== "INVALID_CODE") {
        throw error;
      }
    }
  }
  const context = await auth.$context;
  await context.internalAdapter.deleteUserSessions(enrollment.userId);
}

/** Sets up TOTP for the owner, then prints the backup codes once. */
export async function enrollTotp(auth: Auth, email: string, password: string, { say, ask, showQr }: Prompts) {
  const enrollment = await beginTotpEnrollment(auth, email, password);
  say(
    "\nIf your authenticator app has an entry from an earlier owner:create or owner:reset on this database, delete it" +
      " first: only this one works. It is named Gahyki: and your email, or after the site's host if it is from before" +
      " that naming.",
  );
  say("Add this to your authenticator app (setup key, time-based):");
  showQr?.(enrollment.totpURI);
  say(`  Key: ${setupKeyOf(enrollment.totpURI)}`);
  say(`  URI: ${enrollment.totpURI}\n`);
  await finishTotpEnrollment(auth, enrollment, (retry) =>
    ask(retry ? "That code is wrong; try again: " : "Enter the 6-digit code from the app: "),
  );

  say("\nTwo-factor sign-in is on, and you were signed out of every session.");
  say("Backup codes (each works once; store them offline now, they are not shown again):");
  for (const code of enrollment.backupCodes) {
    say(`  ${code}`);
  }
}

/** Ends every session of the owner; the password and TOTP stay as they are. */
export async function signOutEverywhere(auth: Auth, email: string) {
  const { context, user } = await requireOwner(auth, email);
  await context.internalAdapter.deleteUserSessions(user.id);
}

type Row = Record<string, unknown>;
const pick = (row: Row | null, fields: string[]) =>
  row ? Object.fromEntries(fields.map((field) => [field, row[field] ?? null])) : null;

/**
 * The owner's user: `email`'s account, with the owner role. Otherwise the error says what to fix. The scripts
 * get these errors only with AUTH_OWNER_EMAIL exported: otherwise they read the owner's own email, and
 * owner:create checks a typed one first.
 */
export async function requireOwner(auth: Auth, email: string) {
  const context = await checkedContext(auth);
  const existing = await context.internalAdapter.findUserByEmail(email);
  if (existing) {
    if (!isOwner(existing.user)) {
      throw new Error(
        notOwnerMessage(email, existing.user, "Run unset AUTH_OWNER_EMAIL, so the script reads the owner's email from the database."),
      );
    }
    return { context, user: existing.user };
  }
  const [only, another] = await listOwners(context, 2);
  if (only && !another) {
    throw new Error(
      `The owner account is for ${only.email}; run unset AUTH_OWNER_EMAIL, so the script reads it from the database,` +
        " or change the owner's email.",
    );
  }
  throw new Error(`No account for ${email}.${only ? "" : " Run npm run owner:create."}`);
}

const SESSION_RECORD_FIELDS = ["createdAt", "updatedAt", "ipAddress", "userAgent", "twoFactorVerified"];
const TWO_FACTOR_RECORD_FIELDS = ["failedVerificationCount", "lockedUntil"];

/** What the database knows about past sign-ins, newest first, which deleting the owner removes. */
export async function readSignInRecord(auth: Auth, email: string) {
  const { context, user } = await requireOwner(auth, email);
  const where = [{ field: "userId", value: user.id }];
  const sessions = await context.adapter.findMany<Row>({
    model: "session",
    where,
    // findMany stops at 100 rows unless told otherwise.
    limit: await context.adapter.count({ model: "session", where }),
    sortBy: { field: "createdAt", direction: "desc" },
  });
  const twoFactor = await context.adapter.findOne<Row>({ model: "twoFactor", where });
  return {
    sessions: sessions.map((row) => pick(row, SESSION_RECORD_FIELDS)),
    twoFactor: pick(twoFactor, TWO_FACTOR_RECORD_FIELDS),
  };
}

/** Whether `password` is the owner's current one, by the account sign-in checks. */
async function isCurrentPassword(auth: Auth, email: string, password: string) {
  const { context, user } = await requireOwner(auth, email);
  const hash = (await context.internalAdapter.findCredentialAccount(user.id))?.password;
  return hash ? context.password.verify({ hash, password }) : false;
}

/** The owner and their TOTP row, if any. */
async function ownerTotpRow(auth: Auth, email: string) {
  const { context, user } = await requireOwner(auth, email);
  const row = await context.adapter.findOne<{ secret: string }>({
    model: "twoFactor",
    where: [{ field: "userId", value: user.id }],
  });
  return { context, user, row };
}

/** Whether this BETTER_AUTH_SECRET can read the owner's TOTP secret; true if there is none. */
async function canReadTotpSecret(auth: Auth, email: string) {
  const { context, row } = await ownerTotpRow(auth, email);
  return !row || (await decryptTotpSecret(context, row.secret)) !== undefined;
}

/**
 * The owner's TOTP secret as this BETTER_AUTH_SECRET reads it; if it can't, the error says what to fix.
 * `fromShell`: the secret came from the shell, which the next run would use again without asking.
 */
async function ownerTotpSecret(auth: Auth, email: string, fromShell = false) {
  const { context, user, row } = await ownerTotpRow(auth, email);
  if (!row || !(user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled) {
    throw new Error(`Two-factor sign-in isn't set up for ${email}. Run npm run owner:create.`);
  }
  const secret = await decryptTotpSecret(context, row.secret);
  if (secret === undefined) {
    throw new Error(
      "This BETTER_AUTH_SECRET can't read the TOTP secret, so it isn't the secret used at setup." +
        `${fromShell ? " It came from this shell: run unset BETTER_AUTH_SECRET, then run" : " Run"} this again and paste` +
        " that one (your password manager's copy). If it's lost, follow Recovery in docs/owner-sign-in.md.",
    );
  }
  return secret;
}

/** A BETTER_AUTH_SECRET owner:reset made, and whether this shell still exports the old one. */
export type NewSecret = { value: string; oldInShell: boolean };

export type SetupOptions = Omit<LiveCheckOptions, "madeNewSecret"> & { newSecret?: NewSecret };

const OLD_IN_SHELL =
  " This shell still has the old BETTER_AUTH_SECRET: run unset BETTER_AUTH_SECRET before the next owner script, so it" +
  " asks for the new one.";
const oldInShell = ({ oldInShell }: NewSecret) => (oldInShell ? OLD_IN_SHELL : "");
const SAVE_NEW_SECRET = "in your password manager and as Vercel's BETTER_AUTH_SECRET (Production), if you haven't yet";

/**
 * The end of owner:create and owner:reset: sets up TOTP, prints the backup
 * codes, then checks that production signs in with the password and the new
 * TOTP secret. With `newSecret`, the check waits until the owner says
 * production runs with it, and the closing lines show that secret again.
 * False if the check didn't pass. The closing lines print however it ends,
 * Ctrl-C at a prompt included.
 */
export async function finishSetup(
  auth: Auth,
  config: SiteConfig,
  password: string,
  prompts: Prompts,
  { newSecret, ...options }: SetupOptions = {},
) {
  let enrolled = false;
  let result: Awaited<ReturnType<typeof reportLiveCheck>> | undefined;
  try {
    await enrollTotp(auth, config.ownerEmail, password, prompts);
    enrolled = true;
    const secret = await ownerTotpSecret(auth, config.ownerEmail);
    // No wait for the redeploy when the check can't send anyway.
    result =
      newSecret && !cantSend(config.baseURL) && !(await redeployed(prompts))
        ? "failed"
        : await reportLiveCheck(config, password, secret, prompts, { ...options, madeNewSecret: newSecret !== undefined });
    return result === "passed";
  } finally {
    if (enrolled && result !== "passed") {
      prompts.say(
        result === "other database"
          ? "Setup itself finished on this terminal's database. If it is the right one, keep the backup codes above and the" +
              " new authenticator entry. If it is the wrong one, delete them: they are for that database."
          : "Setup itself finished, so keep the backup codes above and the new authenticator entry.",
      );
    }
    if (newSecret) {
      prompts.say(newSecretClosing(newSecret, enrolled, result));
    }
  }
}

/** The last words of a run that made a new secret: the secret again, and what to do with it. */
function newSecretClosing(newSecret: NewSecret, enrolled: boolean, result?: string) {
  const shown = `\n\n${newSecret.value}\n\n`;
  if (!enrolled) {
    return (
      `\nSetup didn't finish. The new BETTER_AUTH_SECRET:${shown}Save it ${SAVE_NEW_SECRET}. Once Vercel's redeploy` +
      ` with it is Ready, run npm run owner:create to finish, and paste it when it asks.${oldInShell(newSecret)}`
    );
  }
  if (result === "other database") {
    return (
      `\nThe new BETTER_AUTH_SECRET is for this terminal's database:${shown}If that database is the right one, save the` +
      ` secret ${SAVE_NEW_SECRET}; the next owner script asks for it.${oldInShell(newSecret)} If it is the wrong one,` +
      " production now runs with a secret its database can't use: put Vercel's earlier BETTER_AUTH_SECRET back and" +
      " redeploy if you have it and it never leaked, or else run npm run owner:reset against the right database and" +
      " answer yes."
    );
  }
  return (
    `\nThe new BETTER_AUTH_SECRET again:${shown}Save it ${SAVE_NEW_SECRET}; the next owner script asks for it.` +
    `${oldInShell(newSecret)} Once you have stored it and the backup codes, clear this terminal's scrollback.`
  );
}

/** With a new secret, the live check waits until the owner says production runs with it. */
async function redeployed({ say, ask }: Prompts) {
  say(
    "\nPut the new secret in Vercel's BETTER_AUTH_SECRET (Production) and redeploy, if you haven't yet." +
      " The check below needs it there.",
  );
  if ((await ask("Type deployed once the deployment is Ready, or press Enter to check later: ")) === "deployed") {
    return true;
  }
  say("\nNot confirmed, so nothing was sent. Once production runs with the new secret, run npm run owner:check.");
  return false;
}

/**
 * owner:check: signs in on the live site with the password and this terminal's setup. False if the check didn't
 * pass. `secretFromShell`: BETTER_AUTH_SECRET came from the shell.
 */
export async function checkOwner(
  auth: Auth,
  config: SiteConfig,
  prompts: Prompts,
  { secretFromShell, ...options }: LiveCheckOptions & { secretFromShell?: boolean } = {},
) {
  const secret = await ownerTotpSecret(auth, config.ownerEmail, secretFromShell);
  const password = await prompts.ask(`Password for ${config.ownerEmail}: `, true);
  // Checked here first, so a typo doesn't use up a production sign-in.
  if (!(await isCurrentPassword(auth, config.ownerEmail, password))) {
    throw new Error(`That isn't the password for ${config.ownerEmail}.`);
  }
  return (await reportLiveCheck(config, password, secret, prompts, options)) === "passed";
}

/**
 * Deletes the owner with their sessions, password and two-factor row; member and premium accounts stay.
 * Sign-ins still waiting for a code point at the old id, so they can't finish.
 */
async function deleteOwner(auth: Auth, email: string) {
  const { context, user } = await requireOwner(auth, email);
  await context.internalAdapter.deleteUser(user.id);
  // Postgres cascades this; adapters without foreign keys don't.
  await context.adapter.deleteMany({ model: "twoFactor", where: [{ field: "userId", value: user.id }] });
}

/** owner:reset's first question: whether to make a new BETTER_AUTH_SECRET. Asks again until the answer is yes or no. */
export async function wantsNewSecret({ ask }: Pick<Prompts, "ask">) {
  for (;;) {
    const answer = (await ask("Make a new BETTER_AUTH_SECRET? (yes/no): ")).trim().toLowerCase();
    if (answer === "yes" || answer === "y") {
      return true;
    }
    if (answer === "no" || answer === "n") {
      return false;
    }
  }
}

/** Why owner:reset stops when the secret the owner gave can't read the current TOTP secret. */
export const UNREADABLE_SECRET_STOP =
  "This secret can't read your current authenticator key, so nothing changed. Run the script again with the secret" +
  " it was set up with, or answer yes to make a new one.";

const counted = (count: number, one: string, many: string) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

/** What a new secret does beyond the owner's account, before the owner confirms the reset. */
function newSecretWarning(members: number, premium: number) {
  const accounts = [
    ...(members > 0 ? [counted(members, "member", "members")] : []),
    ...(premium > 0 ? [counted(premium, "premium account", "premium accounts")] : []),
  ];
  const lockedOut =
    accounts.length === 0
      ? "No members or premium accounts are registered, so no one else is locked out."
      : `${accounts.join(" and ")} can't sign in with it either, because their TOTP` +
        ` ${members + premium === 1 ? "secret needs" : "secrets need"} the old one: remove them and invite them again` +
        " with the same role (Members in docs/owner-sign-in.md).";
  return (
    "\nWith a new BETTER_AUTH_SECRET, production can't check your new codes until Vercel has it. Once it does, every" +
    ` session ends, premium accounts' and members' too. ${lockedOut} An invitee who already started must open their link again.`
  );
}

/**
 * Runs owner:reset up to TOTP setup on the owner and database of `config`.
 * Nothing is deleted until the secret, the email and the new password pass
 * every check. With `newSecret`, which `auth` must use, it prints that secret
 * after the other checks, before the delete. Returns the new password.
 */
export async function resetOwner(
  auth: Auth,
  { ownerEmail: email, databaseUrl }: Pick<AuthConfig, "ownerEmail" | "databaseUrl">,
  prompts: Prompts,
  newSecret?: NewSecret,
) {
  const context = await checkedContext(auth);
  // Better Auth uses BETTER_AUTH_SECRETS ahead of the secret it is given.
  if (newSecret !== undefined && context.secretConfig !== newSecret.value) {
    throw new Error(
      "Better Auth would use BETTER_AUTH_SECRETS from this shell, not the new secret. Unset it; nothing changed.",
    );
  }
  if ((await listOwners(context, 2)).length > 1) {
    throw new Error("More than one account has the owner role; nothing changed.");
  }
  if (newSecret === undefined && !(await canReadTotpSecret(auth, email))) {
    throw new Error(UNREADABLE_SECRET_STOP);
  }
  const record = await readSignInRecord(auth, email);
  prompts.say(`Sign-in record (save it: the reset deletes it):\n${JSON.stringify(record, null, 2)}`);
  // The host only: the URL carries the database password.
  prompts.say(`\nDatabase: ${new URL(databaseUrl).host}`);
  if (newSecret !== undefined) {
    const count = (role: string) => context.internalAdapter.countTotalUsers([{ field: "role", value: role }]);
    prompts.say(newSecretWarning(await count("member"), await count("premium")));
  }
  if ((await prompts.ask(`Type ${email} to delete the account and set it up again: `)) !== email) {
    throw new Error("Not confirmed; nothing changed.");
  }
  const password = await prompts.askNewPassword(`New password for ${email}`);
  await checkSchemaAndPassword(auth, password);
  if (await isCurrentPassword(auth, email, password)) {
    throw new Error("That is the current password; choose a new one. Nothing changed.");
  }
  if (newSecret !== undefined) {
    prompts.say(
      `\nThe new BETTER_AUTH_SECRET (nothing saves it; it shows again at the end):\n\n${newSecret.value}\n\n` +
        "Save it in your password manager now.",
    );
  }
  // After the last question, so the record shown last is the one deleted.
  const latest = await readSignInRecord(auth, email);
  if (JSON.stringify(latest) !== JSON.stringify(record)) {
    prompts.say(`The record changed while you typed; save this one too:\n${JSON.stringify(latest, null, 2)}`);
  }
  if (newSecret === undefined) {
    prompts.say(
      "Deleting the account. If this stops before it prints the backup codes, run npm run owner:create to finish." +
        " If that fails, run npm run owner:reset again with another new password.",
    );
  } else {
    prompts.say(
      "\nNow set the new secret as Vercel's BETTER_AUTH_SECRET (Production) and redeploy; this reset waits for that" +
        " before it checks the live site.",
    );
    prompts.say(
      "\nDeleting the account. If this stops before it prints the backup codes, run npm run owner:create once Vercel's" +
        " redeploy with the new secret is Ready, and paste the new secret when it asks. If that fails, run npm run" +
        ` owner:reset again with another new password, answer no, and paste the new secret.${oldInShell(newSecret)}`,
    );
  }
  await deleteOwner(auth, email);
  await createOwner(auth, email, password);
  return password;
}
