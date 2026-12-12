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

/** Creates the owner with a password. Sign-ups are off, so this goes around the HTTP route. */
export async function createOwner(auth: Auth, email: string, password: string) {
  const context = await auth.$context;
  await context.explicitSchemaCheck?.();
  const { minPasswordLength, maxPasswordLength } = context.password.config;
  if (password.length < minPasswordLength || password.length > maxPasswordLength) {
    throw new Error(`The password must be ${minPasswordLength}–${maxPasswordLength} characters.`);
  }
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
  const context = await auth.$context;
  const existing = await context.internalAdapter.findUserByEmail(email);
  if (!existing) {
    throw new Error("No account with that email.");
  }
  await context.internalAdapter.deleteUserSessions(existing.user.id);
}
