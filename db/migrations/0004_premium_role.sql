-- The "premium" role, which ranks between member and owner (server/appPages.ts).
-- Written by hand: Better Auth keeps no check constraints, so db:generate has no SQL for it.
-- The default stays 'member', and at most one account is still the owner.
-- The release before writes only 'owner' and 'member', so it keeps running on this; after
-- an Instant Rollback it refuses a premium account's sessions as not allowed.

alter table "user" drop constraint "user_role_check";

alter table "user" add constraint "user_role_check" check ("role" in ('owner', 'premium', 'member'));
