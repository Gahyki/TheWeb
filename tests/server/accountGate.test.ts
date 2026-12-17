import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createApp } from "../../server/app.js";
import { startApiServer } from "../helpers/apiServer.js";
import { authEnv, emptyMemoryDb, OWNER_EMAIL } from "../helpers/authHarness.js";
import { interceptedMemory, MEMBER_EMAIL } from "./registrationHarness.js";

const env = authEnv();
const DAY = 24 * 60 * 60_000;
const PREMIUM_EMAIL = "premium@example.com";

/** The session cookie Better Auth would set for `token`, signed with the test secret. */
const sessionCookie = (token: string) =>
  `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", env.BETTER_AUTH_SECRET ?? "").update(token).digest("base64")}`)}`;

type Case = { role?: unknown; email: string; twoFactorEnabled?: boolean | null; twoFactorVerified?: boolean; expired?: boolean };

describe("/api/me", () => {
  const db = emptyMemoryDb();
  let api: Awaited<ReturnType<typeof startApiServer>>;
  let id = 0;
  /** A user and a live session for them, written the way Better Auth stores them. */
  const signedIn = ({ role, email, twoFactorEnabled = true, twoFactorVerified = true, expired = false }: Case) => {
    id += 1;
    const now = Date.now();
    (db.user as unknown[]).push({
      id: `user-${id}`,
      email,
      name: "Someone",
      emailVerified: false,
      twoFactorEnabled,
      createdAt: new Date(now),
      updatedAt: new Date(now),
      ...(role === undefined ? {} : { role }),
    });
    (db.session as unknown[]).push({
      id: `session-${id}`,
      token: `token-${id}`,
      userId: `user-${id}`,
      expiresAt: new Date(expired ? now - 1 : now + DAY),
      createdAt: new Date(now),
      updatedAt: new Date(now),
      twoFactorVerified,
    });
    return sessionCookie(`token-${id}`);
  };
  const me = (cookie?: string) => fetch(`${api.baseUrl}/api/me`, { headers: cookie ? { cookie } : {} });

  before(async () => {
    api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db) }));
  });
  after(() => api.close());

  test("refuses unless the role fits the email, then unless the sign-in passed a code", async (t) => {
    t.mock.method(console, "warn", () => {});
    const other = "someone@example.com";
    for (const [account, expected] of [
      [{ role: "owner", email: OWNER_EMAIL }, { email: OWNER_EMAIL, role: "owner", menu: [{ path: "/sandbox", label: "Sandbox" }] }],
      [{ role: "member", email: MEMBER_EMAIL }, { email: MEMBER_EMAIL, role: "member", menu: [{ path: "/sandbox", label: "Sandbox" }] }],
      [{ role: "premium", email: PREMIUM_EMAIL }, { email: PREMIUM_EMAIL, role: "premium", menu: [{ path: "/sandbox", label: "Sandbox" }] }],
      [{ role: "owner", email: other }, "not_allowed"],
      [{ role: "member", email: OWNER_EMAIL }, "not_allowed"],
      [{ role: "premium", email: OWNER_EMAIL }, "not_allowed"],
      [{ role: "Premium", email: PREMIUM_EMAIL }, "not_allowed"],
      [{ role: "admin", email: other }, "not_allowed"],
      [{ role: "Owner", email: OWNER_EMAIL }, "not_allowed"],
      [{ role: ["owner"], email: OWNER_EMAIL }, "not_allowed"],
      [{ role: null, email: OWNER_EMAIL }, "not_allowed"],
      [{ email: OWNER_EMAIL }, "not_allowed"],
      [{ email: other }, "not_allowed"],
      // The role is checked first, so an account that is never allowed hears so.
      [{ role: "admin", email: other, twoFactorEnabled: false, twoFactorVerified: false }, "not_allowed"],
      [{ role: "member", email: OWNER_EMAIL, twoFactorVerified: false }, "not_allowed"],
      [{ role: "owner", email: OWNER_EMAIL, twoFactorVerified: false }, "two_factor_required"],
      [{ role: "owner", email: OWNER_EMAIL, twoFactorEnabled: false }, "two_factor_required"],
      [{ role: "owner", email: OWNER_EMAIL, twoFactorEnabled: null }, "two_factor_required"],
      [{ role: "member", email: MEMBER_EMAIL, twoFactorVerified: false }, "two_factor_required"],
      [{ role: "member", email: MEMBER_EMAIL, twoFactorEnabled: false }, "two_factor_required"],
      [{ role: "premium", email: PREMIUM_EMAIL, twoFactorVerified: false }, "two_factor_required"],
      [{ role: "member", email: MEMBER_EMAIL, expired: true }, "signed_out"],
    ] as [Case, string | object][]) {
      const response = await me(signedIn(account));
      const body = await response.json();
      const label = JSON.stringify(account);
      if (typeof expected === "object") {
        assert.equal(response.status, 200, label);
        assert.deepEqual(body, expected, label);
        continue;
      }
      assert.equal(response.status, expected === "signed_out" ? 401 : 403, label);
      assert.equal(body.code, expected, label);
    }
  });

  test("no session, a made-up one or one signed with another secret is 401", async () => {
    // A live session, so only the signature can refuse the copies made from its token.
    assert.equal((await me(signedIn({ role: "owner", email: OWNER_EMAIL }))).status, 200);
    const token = `token-${id}`;
    const forged = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", "another secret of the same kind!").update(token).digest("base64")}`)}`;
    for (const cookie of [undefined, "theme=dark", `better-auth.session_token=${token}`, sessionCookie("no-such-token"), forged]) {
      const response = await me(cookie);
      assert.equal(response.status, 401, cookie);
      assert.equal((await response.json()).code, "signed_out");
    }
  });
});

describe("/api/me when sign-in is down", () => {
  test("is 503 without configuration, and 503 when the session can't be read", async (t) => {
    t.mock.method(console, "error", () => {});
    const off = await startApiServer(createApp({ env: {} }));
    const db = emptyMemoryDb();
    const down = await startApiServer(
      createApp({
        env,
        authDatabase: interceptedMemory(db, (_method, input, call) =>
          input.model === "session" ? Promise.reject(new Error("Connection terminated unexpectedly")) : call(),
        ),
      }),
    );
    try {
      const unconfigured = await fetch(`${off.baseUrl}/api/me`, { headers: { cookie: sessionCookie("token-1") } });
      assert.equal(unconfigured.status, 503);
      assert.equal((await unconfigured.json()).code, "not_configured");
      const unavailable = await fetch(`${down.baseUrl}/api/me`, { headers: { cookie: sessionCookie("token-1") } });
      assert.equal(unavailable.status, 503);
      assert.equal((await unavailable.json()).code, "unavailable");
    } finally {
      await off.close();
      await down.close();
    }
  });
});
