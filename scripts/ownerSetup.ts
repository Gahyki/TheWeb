import { isAPIError } from "better-auth/api";
import type { Auth } from "../server/betterAuth.js";

export type Enrollment = { userId: string; headers: Headers; totpURI: string; backupCodes: string[] };

/** The prompts the owner scripts use; the scripts pass the terminal ones. */
export type Prompts = {
  say: (text: string) => void;
  ask: (question: string, hidden?: boolean) => Promise<string>;
  askNewPassword: (label: string) => Promise<string>;
};

/** Session cookies from a server-side auth call, as a request Cookie header. */
function cookieHeader(responseHeaders: Headers) {
  const cookies = responseHeaders
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter((pair) => !pair.endsWith("="));
  return new Headers({ cookie: cookies.join("; ") });
}

/** Throws unless the schema is current and `password` fits the length rules. */
async function checkSchemaAndPassword(auth: Auth, password: string) {
  const context = await auth.$context;
  await context.explicitSchemaCheck?.();
  const { minPasswordLength, maxPasswordLength } = context.password.config;
  if (password.length < minPasswordLength || password.length > maxPasswordLength) {
    throw new Error(`The password must be ${minPasswordLength}–${maxPasswordLength} characters.`);
  }
}

/** Creates the owner with a password. Sign-ups are off, so this goes around the HTTP route. */
export async function createOwner(auth: Auth, email: string, password: string) {
  await checkSchemaAndPassword(auth, password);
  const context = await auth.$context;
  if ((await context.internalAdapter.countTotalUsers()) > 0) {
    throw new Error("An account already exists.");
  }
  const hash = await context.password.hash(password);
  const user = await context.internalAdapter.createUser(
    { email, name: "Owner", emailVerified: true },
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
 * of one without TOTP yet. Returns the password.
 */
export async function createOwnerIfMissing(auth: Auth, email: string, prompts: Prompts) {
  const context = await auth.$context;
  const existing = await context.internalAdapter.findUserByEmail(email);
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
  const { id, user } = await ownerId(auth, email);
  if ((user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled) {
    throw new Error("Two-factor sign-in is already set up for this account. To start over, run npm run owner:reset.");
  }
  const signIn = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  const headers = cookieHeader(signIn.headers);
  const enabled = await auth.api.enableTwoFactor({ headers, body: { password, method: "totp" } });
  if (enabled.method !== "totp") {
    throw new Error("Expected a TOTP setup.");
  }
  return { userId: id, headers, totpURI: enabled.totpURI, backupCodes: enabled.backupCodes };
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
export async function enrollTotp(auth: Auth, email: string, password: string, { say, ask }: Prompts) {
  const enrollment = await beginTotpEnrollment(auth, email, password);
  const secret = new URL(enrollment.totpURI).searchParams.get("secret");
  say("\nAdd this to your authenticator app (setup key, time-based):");
  say(`  Key: ${secret}`);
  say(`  URI: ${enrollment.totpURI}\n`);
  await finishTotpEnrollment(auth, enrollment, (retry) =>
    ask(retry ? "That code is wrong; try again: " : "Enter the 6-digit code from the app: "),
  );

  say("\nTwo-factor sign-in is on, and every session was signed out.");
  say("Backup codes (each works once; store them offline now, they are not shown again):");
  for (const code of enrollment.backupCodes) {
    say(`  ${code}`);
  }
}

/** Ends every session of the owner; the password and TOTP stay as they are. */
export async function signOutEverywhere(auth: Auth, email: string) {
  const { context, id } = await ownerId(auth, email);
  await context.internalAdapter.deleteUserSessions(id);
}

type Row = Record<string, unknown>;
const pick = (row: Row | null, fields: string[]) =>
  row ? Object.fromEntries(fields.map((field) => [field, row[field] ?? null])) : null;

async function ownerId(auth: Auth, email: string) {
  const context = await auth.$context;
  const existing = await context.internalAdapter.findUserByEmail(email);
  if (!existing) {
    throw new Error(
      `No account for ${email}. Run npm run owner:create, or if AUTH_OWNER_EMAIL changed, set it back.`,
    );
  }
  return { context, id: existing.user.id, user: existing.user };
}

const SESSION_RECORD_FIELDS = ["createdAt", "updatedAt", "ipAddress", "userAgent", "twoFactorVerified"];
const TWO_FACTOR_RECORD_FIELDS = ["failedVerificationCount", "lockedUntil"];

/** What the database knows about past sign-ins, newest first, which deleting the owner removes. */
export async function readSignInRecord(auth: Auth, email: string) {
  const { context, id } = await ownerId(auth, email);
  const where = [{ field: "userId", value: id }];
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
  const { context, id } = await ownerId(auth, email);
  const hash = (await context.internalAdapter.findCredentialAccount(id))?.password;
  return hash ? context.password.verify({ hash, password }) : false;
}

/**
 * Deletes the owner with their sessions, password and two-factor row. Sign-ins
 * still waiting for a code point at the old id, so they can't finish.
 */
async function deleteOwner(auth: Auth, email: string) {
  const { context, id } = await ownerId(auth, email);
  await context.internalAdapter.deleteUser(id);
  // Postgres cascades this; adapters without foreign keys don't.
  await context.adapter.deleteMany({ model: "twoFactor", where: [{ field: "userId", value: id }] });
}

/**
 * Runs owner:reset up to TOTP setup. Nothing is deleted until the email is
 * confirmed and the new password passes every check. Returns the new password.
 */
export async function resetOwner(auth: Auth, email: string, prompts: Prompts) {
  const context = await auth.$context;
  if ((await context.internalAdapter.countTotalUsers()) > 1) {
    throw new Error("More than one account exists; nothing changed.");
  }
  const record = await readSignInRecord(auth, email);
  prompts.say(`Sign-in record (save it: the reset deletes it):\n${JSON.stringify(record, null, 2)}`);
  if ((await prompts.ask(`\nType ${email} to delete the account and set it up again: `)) !== email) {
    throw new Error("Not confirmed; nothing changed.");
  }
  const password = await prompts.askNewPassword(`New password for ${email}`);
  await checkSchemaAndPassword(auth, password);
  if (await isCurrentPassword(auth, email, password)) {
    throw new Error("That is the current password; choose a new one. Nothing changed.");
  }
  const latest = await readSignInRecord(auth, email);
  if (JSON.stringify(latest) !== JSON.stringify(record)) {
    prompts.say(`The record changed while you typed; save this one too:\n${JSON.stringify(latest, null, 2)}`);
  }
  prompts.say(
    "Deleting the account. If this stops, run npm run owner:create to finish. If that fails," +
      " run npm run owner:reset again with another new password.",
  );
  await deleteOwner(auth, email);
  await createOwner(auth, email, password);
  return password;
}
