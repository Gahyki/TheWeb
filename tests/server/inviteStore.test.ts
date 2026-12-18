import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import type { BetterAuthOptions } from "better-auth";
import { parseAuthConfig } from "../../server/authConfig.js";
import { type Auth, createAuth } from "../../server/betterAuth.js";
import {
  cancelInvite,
  createInvite,
  type InviteContext,
  inviteIdentifier,
  listInvites,
  parseInvite,
  readInvite,
  serializeInvite,
} from "../../server/inviteStore.js";
import { INVITE_TTL_MS, type InviteRole, inviteLink, readInviteFragment, setupKeyOf } from "../../server/registrationContract.js";
import { createOwner } from "../../scripts/ownerSetup.js";
import { authEnv, emptyMemoryDb, OWNER_EMAIL, OWNER_PASSWORD } from "../helpers/authHarness.js";
import { freshDatabase, skipPostgres } from "../helpers/postgresHarness.js";

const MEMBER = "member@example.com";
const DAY = 24 * 60 * 60 * 1000;
// The next midnight (UTC): Better Auth checks expiry against the real clock, so these invites must still be open by it.
const NOW = Math.ceil(Date.now() / DAY) * DAY;

function scriptAuth(database: BetterAuthOptions["database"]) {
  const settings = parseAuthConfig(authEnv());
  assert.ok("config" in settings);
  return createAuth(settings.config, database, "script");
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");

type Rows = () => Promise<{ identifier: string; value: string }[]>;

function inviteStoreTests(open: () => Promise<{ auth: Auth; rows: Rows }>) {
  let auth: Auth;
  let context: InviteContext;
  let rows: Rows;
  before(async () => {
    ({ auth, rows } = await open());
    context = await auth.$context;
    await createOwner(auth, OWNER_EMAIL, OWNER_PASSWORD);
  });

  test("an invite stores only the token's hash, and opens for 7 days", async () => {
    const { token, expiresAt } = await createInvite(context, OWNER_EMAIL, ` ${MEMBER.toUpperCase()} `, "member", NOW);
    assert.match(token, /^[A-Za-z0-9]{32}$/);
    assert.equal(expiresAt.getTime(), NOW + INVITE_TTL_MS);
    const stored = (await rows()).filter((row) => parseInvite(row.value));
    assert.deepEqual(
      stored.map((row) => row.identifier),
      [sha256(inviteIdentifier(token))],
    );
    assert.ok(!JSON.stringify(await rows()).includes(token));
    assert.deepEqual((await readInvite(context, token, NOW + INVITE_TTL_MS - 1))?.record, {
      kind: "invite",
      email: MEMBER,
      role: "member",
      createdAt: NOW,
      wrongCodes: 0,
    });
    assert.equal(await readInvite(context, token, NOW + INVITE_TTL_MS), null);
    assert.equal(await readInvite(context, "A".repeat(32), NOW), null);
    await cancelInvite(context, MEMBER, NOW);
  });

  test("the owner, a taken email, a non-email and an email sign-in refuses can't be invited, nor anyone as the owner", async () => {
    // An open invite for the email, which the refused one leaves as it is.
    await createInvite(context, OWNER_EMAIL, "someone@example.com", "member", NOW);
    const before = JSON.stringify(await rows());
    await assert.rejects(createInvite(context, OWNER_EMAIL, "someone@example.com", "owner" as InviteRole, NOW), {
      message: "An invite is for a member or premium account; the owner can't be invited.",
    });
    assert.equal(JSON.stringify(await rows()), before);
    await cancelInvite(context, "someone@example.com", NOW);
    await assert.rejects(createInvite(context, OWNER_EMAIL, OWNER_EMAIL, "member", NOW), /owner/);
    await assert.rejects(createInvite(context, "someone@example.com", OWNER_EMAIL.toUpperCase(), "member", NOW), {
      message: `An account already exists for ${OWNER_EMAIL}.`,
    });
    for (const email of ["not an email", "josé@example.com", "friend@example.c", "a!b@example.com"]) {
      await assert.rejects(createInvite(context, OWNER_EMAIL, email, "member", NOW), { message: "That is not an email address." }, email);
    }
  });

  test("a new invite for an email replaces its open one, role and all; cancel ends it; list shows open ones", async () => {
    const first = await createInvite(context, OWNER_EMAIL, MEMBER, "member", NOW);
    const second = await createInvite(context, OWNER_EMAIL, MEMBER, "premium", NOW + 1);
    assert.deepEqual([first.role, first.replaced], ["member", false]);
    assert.deepEqual([second.role, second.replaced], ["premium", true]);
    assert.equal(await readInvite(context, first.token, NOW + 1), null);
    assert.equal((await readInvite(context, second.token, NOW + 1))?.record.role, "premium");
    await createInvite(context, OWNER_EMAIL, "other@example.com", "member", NOW + 2);
    assert.deepEqual(
      (await listInvites(context, NOW + 3)).map(({ email, role, started, wrongCodes }) => ({ email, role, started, wrongCodes })),
      [
        { email: MEMBER, role: "premium", started: false, wrongCodes: 0 },
        { email: "other@example.com", role: "member", started: false, wrongCodes: 0 },
      ],
    );
    assert.deepEqual(await listInvites(context, NOW + 1 + INVITE_TTL_MS), [
      {
        email: "other@example.com",
        role: "member",
        createdAt: new Date(NOW + 2),
        expiresAt: new Date(NOW + 2 + INVITE_TTL_MS),
        wrongCodes: 0,
        started: false,
      },
    ]);
    assert.deepEqual(await cancelInvite(context, " Member@Example.com ", NOW + 3), { email: MEMBER, cancelled: 1 });
    assert.equal(await readInvite(context, second.token, NOW + 3), null);
    assert.equal((await cancelInvite(context, "other@example.com", NOW + 3)).cancelled, 1);
  });

  test("an invite is consumed once, however many requests race", async () => {
    const { token } = await createInvite(context, OWNER_EMAIL, MEMBER);
    const { internalAdapter } = await auth.$context;
    const consumed = await Promise.all(
      Array.from({ length: 5 }, () => internalAdapter.consumeVerificationValue(inviteIdentifier(token))),
    );
    assert.equal(consumed.filter(Boolean).length, 1);
    assert.equal(await readInvite(context, token), null);
  });

  test("list, replace and cancel see every open invite, past the 100 rows a read returns by default", async () => {
    const emails = Array.from({ length: 101 }, (_, index) => `many-${index}@example.com`);
    for (const [index, email] of emails.entries()) {
      await createInvite(context, OWNER_EMAIL, email, "member", NOW + index);
    }
    try {
      const listed = (await listInvites(context, NOW + 101)).filter((invite) => invite.email.startsWith("many-"));
      assert.deepEqual(
        listed.map((invite) => invite.email),
        emails,
      );
      const newest = emails[100];
      const replacement = await createInvite(context, OWNER_EMAIL, newest, "member", NOW + 101);
      assert.equal(replacement.replaced, true);
      assert.deepEqual(await cancelInvite(context, newest, NOW + 102), { email: newest, cancelled: 1 });
      assert.equal(await readInvite(context, replacement.token, NOW + 102), null);
    } finally {
      for (const email of emails) {
        await cancelInvite(context, email, NOW + 102);
      }
    }
  });
}

describe("invite store (memory)", () => {
  const db = emptyMemoryDb();
  inviteStoreTests(async () => ({
    auth: scriptAuth(memoryAdapter(db)),
    rows: async () => db.verification as { identifier: string; value: string }[],
  }));
});

describe("invite store (Postgres)", { skip: skipPostgres }, () => {
  let database: Awaited<ReturnType<typeof freshDatabase>> | undefined;
  after(() => database?.drop());
  inviteStoreTests(async () => {
    database = await freshDatabase();
    const { pool } = database;
    return {
      auth: scriptAuth(pool),
      rows: async () => (await pool.query('select "identifier", "value" from "verification"')).rows,
    };
  });

  test("the owner has the owner role, a role is one of the three, and one left out is member", async () => {
    assert.ok(database);
    const { pool } = database;
    assert.deepEqual((await pool.query('select "role" from "user"')).rows, [{ role: "owner" }]);
    const insert = (id: string, role: string | null) =>
      pool.query(
        'insert into "user" ("id", "name", "email", "emailVerified", "role") values ($1, $1, $1, false, $2)',
        [id, role],
      );
    await assert.rejects(insert("a", null), /not-null/);
    await assert.rejects(insert("b", "admin"), /user_role_check/);
    await assert.rejects(insert("c", "owner"), /user_one_owner_idx/);
    await insert("d", "member");
    await insert("f", "premium");
    // As the release before 0003 writes an account.
    await pool.query(`insert into "user" ("id", "name", "email", "emailVerified") values ('e', 'e', 'e', false)`);
    assert.deepEqual((await pool.query(`select "role" from "user" where "id" = 'e'`)).rows, [{ role: "member" }]);
  });
});

describe("invite links", () => {
  test("the token rides in the fragment of /sign-in, and only a well-formed one is read", () => {
    const token = "a".repeat(16) + "B".repeat(16);
    const link = inviteLink("https://www.example.com", token);
    assert.equal(link, `https://www.example.com/sign-in#invite=${token}`);
    assert.equal(readInviteFragment(new URL(link).hash), token);
    for (const hash of ["", "#", "#invite=", `#invite=${token}x`, `#invite=${token.slice(1)}-`, `#other=${token}`]) {
      assert.equal(readInviteFragment(hash), null, hash);
    }
  });

  test("the setup key is the otpauth URI's secret", () => {
    assert.equal(setupKeyOf("otpauth://totp/x:y%40example.com?secret=ABC234&issuer=x"), "ABC234");
    assert.equal(setupKeyOf("not a uri"), null);
  });

  test("an invite's value round-trips, and anything else isn't an invite", () => {
    for (const role of ["member", "premium"] as const) {
      const record = { kind: "invite", email: MEMBER, role, createdAt: NOW, wrongCodes: 2, setup: { secret: "s", backupCodes: "b" } } as const;
      assert.deepEqual(parseInvite(serializeInvite(record)), record);
      assert.ok(serializeInvite(record).startsWith('{"kind":"invite",'));
    }
    for (const value of [
      "user-id",
      "0",
      "{}",
      '{"kind":"invite","email":1}',
      '{"kind":"invite","email":"a","createdAt":1,"wrongCodes":0,"setup":{}}',
      '{"kind":"invite","email":"a","role":"owner","createdAt":1,"wrongCodes":0}',
      '{"kind":"invite","email":"a","role":"admin","createdAt":1,"wrongCodes":0}',
      '{"kind":"invite","email":"a","role":null,"createdAt":1,"wrongCodes":0}',
    ]) {
      assert.equal(parseInvite(value), null, value);
    }
  });

  test("an invite from before the premium role, with no role, is a member's", () => {
    assert.deepEqual(parseInvite('{"kind":"invite","email":"a@example.com","createdAt":1,"wrongCodes":0}'), {
      kind: "invite",
      email: "a@example.com",
      role: "member",
      createdAt: 1,
      wrongCodes: 0,
    });
  });
});
