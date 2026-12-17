import type { AuthConfig } from "../server/authConfig.js";
import type { Auth } from "../server/betterAuth.js";
import { INVITE_ROLES, type InviteRole, isInviteRole, ROLE_LABELS } from "../server/registrationContract.js";
import { requireOwner } from "./ownerSetup.js";

export const ROLE_USAGE = [
  "Usage:",
  "  npm run owner:role <email> premium  Make <email>'s member account a premium account",
  "  npm run owner:role <email> member   Make <email>'s premium account a member account",
].join("\n");

export type RoleArgs = { email: string; role: InviteRole };

/** owner:role's arguments, or null when they don't fit ROLE_USAGE. Needs no settings or database. */
export function parseRoleArgs(args: string[]): RoleArgs | null {
  const [email, role, ...rest] = args;
  return email !== undefined && isInviteRole(role) && rest.length === 0 ? { email, role } : null;
}

/**
 * owner:role after the settings load: moves an invited account between member and premium, never to or
 * from the owner. The schema and the owner account must be in place. Returns the exit code.
 */
export async function runRoleScript(
  auth: Auth,
  config: Pick<AuthConfig, "ownerEmail">,
  args: string[],
  say: (text: string) => void,
) {
  const command = parseRoleArgs(args);
  if (command === null) {
    say(ROLE_USAGE);
    return 1;
  }
  const { context } = await requireOwner(auth, config.ownerEmail);
  const email = command.email.trim().toLowerCase();
  if (email === config.ownerEmail) {
    throw new Error("That is the owner's email; the owner's role can't change.");
  }
  const user = (await context.internalAdapter.findUserByEmail(email))?.user as { id: string; role?: unknown } | undefined;
  if (!user) {
    throw new Error(`No account for ${email}.`);
  }
  if (!isInviteRole(user.role)) {
    throw new Error(`${email} isn't a member or premium account; only those change role.`);
  }
  if (user.role === command.role) {
    say(`${email} is already a ${command.role} account.`);
    return 0;
  }
  // Only a member or premium row changes, so this can never touch the owner's.
  const updated = await context.adapter.update({
    model: "user",
    where: [
      { field: "id", value: user.id },
      { field: "role", operator: "in", value: [...INVITE_ROLES] },
    ],
    update: { role: command.role, name: ROLE_LABELS[command.role] },
  });
  if (!updated) {
    throw new Error(`${email}'s account changed while this ran; nothing changed. Run the command again.`);
  }
  say(`${email} is now a ${command.role} account; it was a ${user.role} account. Their sessions stay, and their next page uses the new role.`);
  return 0;
}
