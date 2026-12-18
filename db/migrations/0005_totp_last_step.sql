-- The last TOTP time step accepted for this account, so a code works once. Nullable: older code ignores it.
alter table "twoFactor" add column "lastAcceptedStep" bigint;
