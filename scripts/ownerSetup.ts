import type { Auth } from "../server/betterAuth.js";

export type Enrollment = { userId: string; headers: Headers; totpURI: string; backupCodes: string[] };

/** Session cookies from a server-side auth call, as a request Cookie header. */
function cookieHeader(responseHeaders: Headers) {
  const cookies = responseHeaders
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .filter((pair) => !pair.endsWith("="));
  return new Headers({ cookie: cookies.join("; ") });
}

/** Throws unless the schema is current and `password` fits the length rules. */
export async function checkNewPassword(auth: Auth, password: string) {
  const context = await auth.$context;
  await context.explicitSchemaCheck?.();
  const { minPasswordLength, maxPasswordLength } = context.password.config;
  if (password.length < minPasswordLength || password.length > maxPasswordLength) {
    throw new Error(`The password must be ${minPasswordLength}–${maxPasswordLength} characters.`);
  }
}

/** Creates the owner with a password. Sign-ups are off, so this goes around the HTTP route. */
export async function createOwner(auth: Auth, email: string, password: string) {
  await checkNewPassword(auth, password);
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

/** Signs in with the password and starts TOTP setup: returns the otpauth:// URI and backup codes. */
export async function beginTotpEnrollment(auth: Auth, email: string, password: string): Promise<Enrollment> {
  const context = await auth.$context;
  const existing = await context.internalAdapter.findUserByEmail(email);
  if (!existing) {
    throw new Error("No account with that email.");
  }
  if ((existing.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled) {
    throw new Error("Two-factor sign-in is already set up for this account.");
  }
  const signIn = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  const headers = cookieHeader(signIn.headers);
  const enabled = await auth.api.enableTwoFactor({ headers, body: { password, method: "totp" } });
  if (enabled.method !== "totp") {
    throw new Error("Expected a TOTP setup.");
  }
  return { userId: existing.user.id, headers, totpURI: enabled.totpURI, backupCodes: enabled.backupCodes };
}

/**
 * Confirms the first code, then signs out every session: any session made
 * before TOTP was on never passed it, and could otherwise re-enroll 2FA.
 */
export async function finishTotpEnrollment(auth: Auth, enrollment: Enrollment, code: string) {
  await auth.api.verifyTOTP({ headers: enrollment.headers, body: { code } });
  const context = await auth.$context;
  await context.internalAdapter.deleteUserSessions(enrollment.userId);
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
    throw new Error("No account with that email.");
  }
  return { context, id: existing.user.id };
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
    limit: Math.max(1, await context.adapter.count({ model: "session", where })),
    sortBy: { field: "createdAt", direction: "desc" },
  });
  const twoFactor = await context.adapter.findOne<Row>({ model: "twoFactor", where });
  return {
    sessions: sessions.map((row) => pick(row, SESSION_RECORD_FIELDS)),
    twoFactor: pick(twoFactor, TWO_FACTOR_RECORD_FIELDS),
  };
}

/** Whether `password` is the owner's current one. */
export async function isCurrentPassword(auth: Auth, email: string, password: string) {
  const { context, id } = await ownerId(auth, email);
  const hash = (await context.internalAdapter.findAccounts(id)).find(
    (account) => account.providerId === "credential",
  )?.password;
  return hash ? context.password.verify({ hash, password }) : false;
}

/**
 * Deletes the owner with their sessions, password and two-factor row. Sign-ins
 * still waiting for a code point at the old id, so they can't finish.
 */
export async function deleteOwner(auth: Auth, email: string) {
  const { context, id } = await ownerId(auth, email);
  await context.internalAdapter.deleteUser(id);
  // Postgres cascades this; adapters without foreign keys don't.
  await context.adapter.deleteMany({ model: "twoFactor", where: [{ field: "userId", value: id }] });
}
