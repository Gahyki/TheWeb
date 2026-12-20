-- An account's first and last name, which registration asks for and Settings changes; never unique, never an identifier. Nullable: older code ignores them, and the owner and earlier accounts have none until they set one.
alter table "user" add column "firstName" text, add column "lastName" text;
