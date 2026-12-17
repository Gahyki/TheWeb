import type { AuthContext } from "@better-auth/core";
import { generateRandomString } from "better-auth/crypto";
import * as z from "zod";
import { INVITE_TTL_MS, type InviteRole, isInviteRole } from "./registrationContract.js";

/** Better Auth stores verification identifiers with this prefix hashed (verification.storeIdentifier). */
export const INVITE_IDENTIFIER_PREFIX = "invite:";
// serializeInvite writes "kind" first, so open invites can be found without the token.
const VALUE_PREFIX = '{"kind":"invite",';
const CANCEL_ROUNDS = 5;

/** The pending TOTP setup, encrypted with the auth secret the way the twoFactor row stores it. */
export type InviteSetup = { secret: string; backupCodes: string };

/** A verification row's value for an invite. */
export type InviteRecord = {
  kind: "invite";
  email: string;
  role: InviteRole;
  createdAt: number;
  wrongCodes: number;
  setup?: InviteSetup;
};

export type Invite = { record: InviteRecord; expiresAt: Date };

export type OpenInvite = { email: string; role: InviteRole; createdAt: Date; expiresAt: Date; wrongCodes: number; started: boolean };

/** `await auth.$context` in the scripts, `ctx.context` in an endpoint. */
export type InviteContext = {
  adapter: Pick<AuthContext["adapter"], "findMany" | "count" | "deleteMany">;
  internalAdapter: Pick<AuthContext["internalAdapter"], "findUserByEmail" | "createVerificationValue" | "findVerificationValue">;
};
type Row = { id: string; value: string; expiresAt: Date | string };

/** 32 letters and digits: about 190 bits. */
export const newInviteToken = () => generateRandomString(32, "a-z", "A-Z", "0-9");

export const inviteIdentifier = (token: string) => `${INVITE_IDENTIFIER_PREFIX}${token}`;

export function serializeInvite({ email, role, createdAt, wrongCodes, setup }: InviteRecord) {
  return JSON.stringify({ kind: "invite", email, role, createdAt, wrongCodes, ...(setup ? { setup } : {}) });
}

export function parseInvite(value: string): InviteRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  // Invites from before the premium role have none; they are for members.
  const { kind, email, role = "member", createdAt, wrongCodes, setup } = parsed as Record<string, unknown>;
  if (
    kind !== "invite" ||
    typeof email !== "string" ||
    !isInviteRole(role) ||
    !Number.isSafeInteger(createdAt) ||
    !Number.isSafeInteger(wrongCodes)
  ) {
    return null;
  }
  const record: InviteRecord = { kind, email, role, createdAt: createdAt as number, wrongCodes: wrongCodes as number };
  if (setup === undefined) {
    return record;
  }
  const { secret, backupCodes } = (setup ?? {}) as Record<string, unknown>;
  if (typeof secret !== "string" || typeof backupCodes !== "string") {
    return null;
  }
  return { ...record, setup: { secret, backupCodes } };
}

const expiry = (row: Row) => new Date(row.expiresAt);

/** Unexpired invite rows, oldest invite first. */
async function openInviteRows(context: InviteContext, now: number) {
  const where = [{ field: "value", operator: "starts_with" as const, value: VALUE_PREFIX }];
  const rows = await context.adapter.findMany<Row>({
    model: "verification",
    where,
    // findMany stops at 100 rows unless told otherwise.
    limit: Math.max(await context.adapter.count({ model: "verification", where }), 1),
  });
  // By the invite's own time: a start or a wrong code writes its row again.
  return rows
    .flatMap((row) => {
      const record = parseInvite(row.value);
      return record && expiry(row).getTime() > now ? [{ row, record }] : [];
    })
    .sort((a, b) => a.record.createdAt - b.record.createdAt);
}

/** The invite for `token` if it is open, else null. Reads only. */
export async function readInvite(context: InviteContext, token: string, now = Date.now()): Promise<Invite | null> {
  const row = await context.internalAdapter.findVerificationValue(inviteIdentifier(token));
  const record = row && parseInvite(row.value);
  if (!row || !record || new Date(row.expiresAt).getTime() <= now) {
    return null;
  }
  return { record, expiresAt: new Date(row.expiresAt) };
}

/**
 * Opens an invite for `email` with `role`, replacing any open one for it. Refuses the owner's
 * email and an email that already has an account. Returns the token once; only its hash is stored.
 */
export async function createInvite(
  context: InviteContext,
  ownerEmail: string,
  email: string,
  role: InviteRole = "member",
  now = Date.now(),
) {
  // Before the cancel below, so a caller that gets past the type can't end the email's open invite.
  if (!isInviteRole(role)) {
    throw new Error("An invite is for a member or premium account; the owner can't be invited.");
  }
  const address = email.trim().toLowerCase();
  // Sign-in's check: an address it refuses could register but never sign in.
  if (!z.email().safeParse(address).success) {
    throw new Error("That is not an email address.");
  }
  if (address === ownerEmail) {
    throw new Error("That is the owner's email; the owner can't be invited.");
  }
  const { cancelled } = await cancelInvite(context, address, now);
  // After the cancel, so a finish that used the old invite meanwhile is seen.
  const existing = (await context.internalAdapter.findUserByEmail(address))?.user as { role?: unknown } | undefined;
  if (existing) {
    const taken = `An account already exists for ${address}`;
    if (existing.role === role) {
      throw new Error(`${taken}; it is already a ${role} account.`);
    }
    // owner:role moves only member and premium accounts.
    if (!isInviteRole(existing.role)) {
      throw new Error(`${taken}.`);
    }
    throw new Error(`${taken}; it is a ${existing.role} account. To make it a ${role} account, run npm run owner:role ${address} ${role}.`);
  }
  const token = newInviteToken();
  const expiresAt = new Date(now + INVITE_TTL_MS);
  const created = await context.internalAdapter.createVerificationValue({
    identifier: inviteIdentifier(token),
    value: serializeInvite({ kind: "invite", email: address, role, createdAt: now, wrongCodes: 0 }),
    expiresAt,
  });
  if (!created) {
    throw new Error("The invite could not be stored.");
  }
  return { token, email: address, role, expiresAt, replaced: cancelled > 0 };
}

export async function listInvites(context: InviteContext, now = Date.now()): Promise<OpenInvite[]> {
  return (await openInviteRows(context, now)).map(({ row, record }) => ({
    email: record.email,
    role: record.role,
    createdAt: new Date(record.createdAt),
    expiresAt: expiry(row),
    wrongCodes: record.wrongCodes,
    started: record.setup !== undefined,
  }));
}

/**
 * Deletes the open invites for `email` until none is left; returns the email as stored and how many it deleted.
 * A start or a wrong code writes the invite again under a new id, so a delete can miss it.
 */
export async function cancelInvite(context: InviteContext, email: string, now = Date.now()) {
  const address = email.trim().toLowerCase();
  let cancelled = 0;
  for (let round = 0; ; round += 1) {
    const rows = (await openInviteRows(context, now)).filter(({ record }) => record.email === address);
    if (rows.length === 0) {
      return { email: address, cancelled };
    }
    if (round === CANCEL_ROUNDS) {
      throw new Error(`The invite for ${address} is in use right now; run the command again.`);
    }
    for (const { row } of rows) {
      cancelled += await context.adapter.deleteMany({ model: "verification", where: [{ field: "id", value: row.id }] });
    }
  }
}
