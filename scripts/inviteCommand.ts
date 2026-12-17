import type { AuthConfig } from "../server/authConfig.js";
import type { Auth } from "../server/betterAuth.js";
import { cancelInvite, createInvite, type InviteContext, listInvites } from "../server/inviteStore.js";
import { INVITE_DAYS, INVITE_WRONG_CODES, type InviteRole, inviteLink, isInviteRole } from "../server/registrationContract.js";
import { requireOwner } from "./ownerSetup.js";

export const INVITE_USAGE = [
  "Usage:",
  "  npm run owner:invite <email> [member|premium]  Make an invite link for <email> (member by default)",
  "  npm run owner:invite list                      Show the open invites",
  "  npm run owner:invite cancel <email>            Cancel the open invite for <email>",
].join("\n");

export type InviteDeps = {
  context: InviteContext;
  config: Pick<AuthConfig, "baseURL" | "ownerEmail">;
  say: (text: string) => void;
  now?: number;
};

const utc = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

export type InviteArgs = { action: "invite"; email: string; role: InviteRole } | { action: "list" } | { action: "cancel"; email: string };

/** owner:invite's arguments, or null when they don't fit INVITE_USAGE. Needs no settings or database. */
export function parseInviteArgs(args: string[]): InviteArgs | null {
  const [first, second, ...rest] = args;
  if (first === undefined || rest.length > 0) {
    return null;
  }
  if (first === "list") {
    return second === undefined ? { action: "list" } : null;
  }
  if (first === "cancel") {
    return second === undefined ? null : { action: "cancel", email: second };
  }
  const role = second ?? "member";
  return isInviteRole(role) ? { action: "invite", email: first, role } : null;
}

/** Runs owner:invite's arguments; returns the exit code. */
export async function runInviteCommand(args: string[], { context, config, say, now = Date.now() }: InviteDeps) {
  const command = parseInviteArgs(args);
  if (command === null) {
    say(INVITE_USAGE);
    return 1;
  }
  if (command.action === "list") {
    const invites = await listInvites(context, now);
    for (const invite of invites) {
      say(
        `${invite.email} (${invite.role}): created ${utc(invite.createdAt)}, expires ${utc(invite.expiresAt)},` +
          ` setup started ${invite.started ? "yes" : "no"}, wrong codes ${invite.wrongCodes}/${INVITE_WRONG_CODES}`,
      );
    }
    if (invites.length === 0) {
      say("No open invites.");
    }
    return 0;
  }
  if (command.action === "cancel") {
    const { email, cancelled } = await cancelInvite(context, command.email, now);
    if (cancelled === 0) {
      say(`No open invite for ${email}.`);
      return 1;
    }
    say(`Cancelled the invite for ${email}.`);
    return 0;
  }
  const invite = await createInvite(context, config.ownerEmail, command.email, command.role, now);
  say(`Invite for ${invite.email} (${invite.role}): works until ${utc(invite.expiresAt)} (${INVITE_DAYS} days), once.`);
  say(`  ${inviteLink(config.baseURL, invite.token)}`);
  say(`Send it yourself; anyone with the link can register as ${invite.email}.`);
  if (invite.replaced) {
    say(`The earlier invite for ${invite.email} no longer works.`);
  }
  return 0;
}

/** owner:invite after the settings load: the schema and the owner account must be in place. */
export async function runInviteScript(auth: Auth, config: InviteDeps["config"], args: string[], say: InviteDeps["say"]) {
  const { context } = await requireOwner(auth, config.ownerEmail);
  return runInviteCommand(args, { context, config, say });
}
