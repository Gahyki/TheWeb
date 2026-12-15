import type { AuthContext } from "@better-auth/core";
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { createOTP } from "@better-auth/utils/otp";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware, isAPIError } from "better-auth/api";
import { generateRandomString, symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import * as z from "zod";
import { inviteIdentifier, type InviteRecord, type InviteSetup, parseInvite, readInvite, serializeInvite } from "./inviteStore.js";
import {
  INVITE_TOKEN,
  INVITE_WRONG_CODES,
  REGISTER_CHECK_PATH,
  REGISTER_ERRORS,
  REGISTER_FINISH_PATH,
  REGISTER_PATHS,
  REGISTER_START_PATH,
  type RegisterCheckResponse,
  type RegisterErrorCode,
  type RegisterFinishResponse,
  type RegisterStartResponse,
  TOTP_CODE,
  totpIssuer,
} from "./registrationContract.js";

export type RegistrationOptions = { ownerEmail: string };

const token = z.string().regex(INVITE_TOKEN);
// The two-factor plugin's TOTP settings, so its sign-in check reads the same codes.
const TOTP = { digits: 6, period: 30 };
const STATUS = { 400: "BAD_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 409: "CONFLICT" } as const;

function refusal(code: RegisterErrorCode) {
  const { status, message } = REGISTER_ERRORS[code];
  return APIError.from(STATUS[status], { code, message });
}

/** The open invite for `token`; refused if it is the owner's or its email already has an account. */
async function open(context: AuthContext, ownerEmail: string, token: string) {
  const invite = await readInvite(context, token);
  if (!invite || invite.record.email.toLowerCase() === ownerEmail) {
    throw refusal("INVALID_INVITE");
  }
  if (await context.internalAdapter.findUserByEmail(invite.record.email)) {
    throw refusal("ALREADY_REGISTERED");
  }
  return invite;
}

/** Deletes the invite's row and returns it, or null if another request used it first. */
async function useUp(context: AuthContext, token: string) {
  const used = await context.internalAdapter.consumeVerificationValue(inviteIdentifier(token));
  const record = used && parseInvite(used.value);
  return used && record ? { record, expiresAt: new Date(used.expiresAt) } : null;
}

/** Stores the invite again, so it stays open until the same time. */
const reopen = (context: AuthContext, token: string, record: InviteRecord, expiresAt: Date) =>
  context.internalAdapter.createVerificationValue({ identifier: inviteIdentifier(token), value: serializeInvite(record), expiresAt });

/** A TOTP secret and 10 backup codes, made and encrypted the way the two-factor plugin's enable does. */
async function newSetup(context: AuthContext) {
  const secret = generateRandomString(32);
  const backupCodes = Array.from({ length: 10 }, () => generateRandomString(10, "a-z", "0-9", "A-Z")).map(
    (code) => `${code.slice(0, 5)}-${code.slice(5)}`,
  );
  const key = context.secretConfig;
  const setup: InviteSetup = {
    secret: await symmetricEncrypt({ key, data: secret }),
    backupCodes: await symmetricEncrypt({ key, data: JSON.stringify(backupCodes) }),
  };
  return { secret, setup };
}

/**
 * Registration with an invite: check it, start the TOTP setup, then finish with the
 * password and a code. No session is read or made; the invite is the credential.
 */
export const registration = (options: RegistrationOptions) =>
  ({
    id: "registration",
    endpoints: {
      registerCheck: createAuthEndpoint(
        REGISTER_CHECK_PATH,
        { method: "POST", body: z.object({ token }), use: [formCsrfMiddleware] },
        async (ctx) => {
          const { record, expiresAt } = await open(ctx.context, options.ownerEmail, ctx.body.token);
          return ctx.json({ email: record.email, expiresAt: expiresAt.toISOString() } satisfies RegisterCheckResponse);
        },
      ),
      registerStart: createAuthEndpoint(
        REGISTER_START_PATH,
        { method: "POST", body: z.object({ token }), use: [formCsrfMiddleware] },
        async (ctx) => {
          await open(ctx.context, options.ownerEmail, ctx.body.token);
          const { secret, setup } = await newSetup(ctx.context);
          const started = await runWithTransaction(ctx.context.adapter, async () => {
            const used = await useUp(ctx.context, ctx.body.token);
            if (used) {
              await reopen(ctx.context, ctx.body.token, { ...used.record, setup }, used.expiresAt);
            }
            return used;
          });
          if (!started) {
            throw refusal("INVITE_BUSY");
          }
          const totpURI = createOTP(secret, TOTP).url(totpIssuer(ctx.context.appName), started.record.email);
          return ctx.json({ totpURI } satisfies RegisterStartResponse);
        },
      ),
      registerFinish: createAuthEndpoint(
        REGISTER_FINISH_PATH,
        {
          method: "POST",
          body: z.object({ token, password: z.string(), code: z.string().regex(TOTP_CODE) }),
          use: [formCsrfMiddleware],
        },
        async (ctx) => {
          const { context } = ctx;
          const { token, password, code } = ctx.body;
          const invite = await open(context, options.ownerEmail, token);
          if (!invite.record.setup) {
            throw refusal("SETUP_NOT_STARTED");
          }
          const { minPasswordLength, maxPasswordLength } = context.password.config;
          if (password.length < minPasswordLength) {
            throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.PASSWORD_TOO_SHORT);
          }
          if (password.length > maxPasswordLength) {
            throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.PASSWORD_TOO_LONG);
          }
          const key = context.secretConfig;
          let outcome: RegisterErrorCode | RegisterFinishResponse;
          try {
            // Refusals are returned, not thrown: a throw rolls back, and the invite stays as it was.
            outcome = await runWithTransaction(context.adapter, async () => {
              const used = await useUp(context, token);
              if (!used) {
                return "INVITE_BUSY";
              }
              const { record, expiresAt } = used;
              if (!record.setup) {
                throw refusal("SETUP_NOT_STARTED");
              }
              const secret = await symmetricDecrypt({ key, data: record.setup.secret });
              if (!(await createOTP(secret, TOTP).verify(code))) {
                const wrongCodes = record.wrongCodes + 1;
                if (wrongCodes >= INVITE_WRONG_CODES) {
                  return "TOO_MANY_SETUP_CODES";
                }
                await reopen(context, token, { ...record, wrongCodes }, expiresAt);
                return "INVALID_SETUP_CODE";
              }
              const backupCodes: string[] = JSON.parse(await symmetricDecrypt({ key, data: record.setup.backupCodes }));
              const hash = await context.password.hash(password);
              const user = await context.internalAdapter.createUser(
                { email: record.email, name: "Member", emailVerified: false, role: "member", twoFactorEnabled: true },
                { method: "email-password" },
              );
              await context.internalAdapter.linkAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: hash });
              // Inside the transaction, so on its connection.
              await (await getCurrentAdapter(context.adapter)).create({
                model: "twoFactor",
                data: {
                  userId: user.id,
                  secret: record.setup.secret,
                  backupCodes: record.setup.backupCodes,
                  verified: true,
                  failedVerificationCount: 0,
                },
              });
              return { email: record.email, backupCodes };
            });
          } catch (error) {
            if (isAPIError(error)) {
              throw error;
            }
            // Another request may have made the account first; the email is unique.
            if (await context.internalAdapter.findUserByEmail(invite.record.email).catch(() => null)) {
              throw refusal("ALREADY_REGISTERED");
            }
            console.error("Registration failed.", error instanceof Error ? error.message : error);
            throw APIError.from("INTERNAL_SERVER_ERROR", { code: "REGISTRATION_FAILED", message: "Registration failed. Try again." });
          }
          if (typeof outcome === "string") {
            throw refusal(outcome);
          }
          return ctx.json(outcome);
        },
      ),
    },
    rateLimit: [{ pathMatcher: (path: string) => REGISTER_PATHS.has(path), window: 60, max: 5 }],
  }) satisfies BetterAuthPlugin;
