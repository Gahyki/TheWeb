-- OpenID Connect: authorization codes, refresh tokens and access tokens for the apps that sign
-- in through this site. Each is stored as a hash and tied to the session it came from, so it
-- ends with that session or its user. New tables only: the release before this one never reads
-- them, so an Instant Rollback past this migration is safe.

create table "oidcCode" ("id" text not null primary key, "codeHash" text not null unique, "clientId" text not null, "redirectUri" text not null, "scope" text not null, "nonce" text not null, "codeChallenge" text not null, "familyId" text not null, "userId" text not null references "user" ("id") on delete cascade, "sessionId" text not null references "session" ("id") on delete cascade, "expiresAt" timestamptz not null, "usedAt" timestamptz, "createdAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "oidcRefreshToken" ("id" text not null primary key, "tokenHash" text not null unique, "familyId" text not null, "generation" integer not null, "parentId" text, "clientId" text not null, "scope" text not null, "userId" text not null references "user" ("id") on delete cascade, "sessionId" text not null references "session" ("id") on delete cascade, "expiresAt" timestamptz not null, "usedAt" timestamptz, "revokedAt" timestamptz, "createdAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "oidcAccessToken" ("id" text not null primary key, "tokenHash" text not null unique, "familyId" text not null, "clientId" text not null, "scope" text not null, "userId" text not null references "user" ("id") on delete cascade, "sessionId" text not null references "session" ("id") on delete cascade, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null);

create index "oidcCode_userId_idx" on "oidcCode" ("userId");

create index "oidcCode_sessionId_idx" on "oidcCode" ("sessionId");

create index "oidcCode_expiresAt_idx" on "oidcCode" ("expiresAt");

create index "oidcRefreshToken_familyId_idx" on "oidcRefreshToken" ("familyId");

create index "oidcRefreshToken_userId_idx" on "oidcRefreshToken" ("userId");

create index "oidcRefreshToken_sessionId_idx" on "oidcRefreshToken" ("sessionId");

create index "oidcRefreshToken_expiresAt_idx" on "oidcRefreshToken" ("expiresAt");

create index "oidcAccessToken_familyId_idx" on "oidcAccessToken" ("familyId");

create index "oidcAccessToken_userId_idx" on "oidcAccessToken" ("userId");

create index "oidcAccessToken_sessionId_idx" on "oidcAccessToken" ("sessionId");

create index "oidcAccessToken_expiresAt_idx" on "oidcAccessToken" ("expiresAt");
