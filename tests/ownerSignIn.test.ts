import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../server/app.js";
import {
  createOwnerSignIn,
  MESSAGES,
  type Outcome,
  type OwnerAuth,
  type OwnerSignIn,
} from "../src/auth/ownerSignIn.js";
import { startApiServer } from "./apiServer.js";

type Failure = { name?: string; status?: number; code?: string };
type Reply = { status: number; body?: unknown };
type Script = {
  session?: string | null;
  signIn?: Failure;
  noSessionAfterSignIn?: boolean;
  sessionError?: Failure;
  refresh?: Failure;
  writtenDuringRefresh?: string | null;
  signOut?: Failure;
  me?: (token: string) => Reply | "network" | Promise<Reply>;
  apiBase?: string;
};

const apiError = (status: number, code?: string): Failure => ({ name: "AuthApiError", status, code });
const retryable = (status = 0): Failure => ({ name: "AuthRetryableFetchError", status });

const API = "https://api.test";
const OWNER_ID = "8d0f6e3c-2b1a-4c5d-9e8f-7a6b5c4d3e2f";
const REFUSED: Outcome = { step: "credentials", error: MESSAGES.refused, invalid: "password" };
const STALE: Reply = { status: 401, body: { error: "Sign-in required." } };
const DISCARDED: Failure = { name: "AuthRefreshDiscardedError", status: 409 };

const OWNER: Reply = { status: 200, body: { id: OWNER_ID } };

function harness(script: Script = {}) {
  const calls: string[] = [];
  let token = script.session ?? null;
  const listeners: ((event: string) => void)[] = [];
  const auth: OwnerAuth = {
    async signInWithPassword({ email, password }) {
      calls.push(`signIn ${email} ${password}`);
      if (script.signIn) {
        return { error: script.signIn };
      }
      token = script.noSessionAfterSignIn ? null : "aal1";
      return { error: null };
    },
    async getSession() {
      calls.push("getSession");
      if (script.sessionError) {
        return { data: { session: null }, error: script.sessionError };
      }
      return {
        data: { session: token ? { access_token: token, user: { id: OWNER_ID } } : null },
        error: null,
      };
    },
    async refreshSession() {
      calls.push("refreshSession");
      if (script.writtenDuringRefresh !== undefined) {
        token = script.writtenDuringRefresh;
      }
      if (script.refresh) {
        return { data: { session: null }, error: script.refresh };
      }
      token = `${token}-refreshed`;
      return { data: { session: { access_token: token, user: { id: OWNER_ID } } }, error: null };
    },
    async signOut({ scope }) {
      calls.push(`signOut ${scope}`);
      token = null;
      return { error: script.signOut ?? null };
    },
    onAuthStateChange(callback) {
      calls.push("subscribe");
      listeners.push(callback);
      return { data: { subscription: { unsubscribe: () => calls.push("unsubscribe") } } };
    },
  };
  const flow = createOwnerSignIn({
    auth,
    apiBase: script.apiBase ?? API,
    fetch: async (url, init) => {
      calls.push(`GET ${url} ${init.headers.Authorization}`);
      const reply = await (script.me ?? (() => OWNER))(init.headers.Authorization.replace(/^Bearer /, ""));
      if (reply === "network") {
        throw new TypeError("Failed to fetch");
      }
      return {
        status: reply.status,
        json: async () => {
          if (reply.body === undefined) {
            throw new SyntaxError("Unexpected token '<'");
          }
          return reply.body;
        },
      };
    },
  });
  return {
    flow,
    calls,
    session: () => token,
    emit: (event: string) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

test("the password signs the owner in", async () => {
  const { flow, calls, session } = harness();
  assert.deepEqual(await flow.signIn("owner@example.com", "hunter22"), { step: "signedIn" });
  assert.deepEqual(calls, ["signIn owner@example.com hunter22", "getSession", `GET ${API}/api/me Bearer aal1`]);
  assert.equal(session(), "aal1");
});

test("the real /api/me signs in a password-only (aal1) session", async () => {
  const keys = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test", alg: "ES256" };
  const projectUrl = "https://test-project.supabase.co";
  const api = await startApiServer(
    createApp({
      env: { SUPABASE_URL: projectUrl, AUTH_ALLOWED_USER_IDS: OWNER_ID },
      authKeys: createLocalJWKSet({ keys: [jwk] }),
    }),
  );
  const jwt = (aal: string) =>
    new SignJWT({ role: "authenticated", aal, session_id: "5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d" })
      .setProtectedHeader({ alg: "ES256", kid: "test" })
      .setIssuer(`${projectUrl}/auth/v1`)
      .setAudience("authenticated")
      .setSubject(OWNER_ID)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(keys.privateKey);
  try {
    const { flow } = harness({
      me: async (aal) => {
        const response = await fetch(`${api.baseUrl}/api/me`, {
          headers: { Authorization: `Bearer ${await jwt(aal)}` },
        });
        return { status: response.status, body: await response.json() };
      },
    });
    assert.deepEqual(await flow.signIn("owner@example.com", "hunter22"), { step: "signedIn" });
  } finally {
    await api.close();
  }
});

test("without a base URL the API is same-origin", async () => {
  const { flow, calls } = harness({ session: "aal1", apiBase: "" });
  assert.deepEqual(await flow.resume(), { step: "signedIn" });
  assert.deepEqual(calls, ["getSession", "GET /api/me Bearer aal1"]);
});

for (const [label, error, expected] of [
  ["a wrong password", apiError(400, "invalid_credentials"), REFUSED],
  ["an unconfirmed email", apiError(400, "email_not_confirmed"), REFUSED],
  ["a banned user", apiError(400, "user_banned"), REFUSED],
  [
    "a rate limit",
    apiError(429, "over_request_rate_limit"),
    { step: "credentials", error: MESSAGES.tooMany },
  ],
  ["a network failure", retryable(0), { step: "credentials", error: MESSAGES.unavailable }],
  ["a 503", retryable(503), { step: "credentials", error: MESSAGES.unavailable }],
  ["a reply that is not JSON", { name: "AuthUnknownError" }, { step: "credentials", error: MESSAGES.unavailable }],
] as const) {
  test(`${label} at the password step never reaches the API`, async () => {
    const { flow, calls } = harness({ signIn: error });
    assert.deepEqual(await flow.signIn("someone@example.com", "guess"), expected);
    assert.deepEqual(calls, ["signIn someone@example.com guess"]);
  });
}

for (const [label, reply] of [
  ["not_allowed", { status: 403, body: { error: "This account is not allowed here.", code: "not_allowed" } }],
  ["a 403 that is not JSON", { status: 403 }],
  ["a 403 with an unknown code", { status: 403, body: { error: "No.", code: "other" } }],
] as const) {
  test(`/api/me ${label} refuses like a wrong password and signs out locally`, async () => {
    const { flow, calls, session } = harness({ me: () => reply });
    assert.deepEqual(await flow.signIn("stranger@example.com", "right-password"), REFUSED);
    assert.deepEqual(calls, [
      "signIn stranger@example.com right-password",
      "getSession",
      `GET ${API}/api/me Bearer aal1`,
      "signOut local",
    ]);
    assert.equal(session(), null);
  });
}

for (const [label, reply, error] of [
  ["503", { status: 503, body: { error: "Sign-in is not configured." } }, MESSAGES.unavailable],
  ["502 that is not JSON", { status: 502 }, MESSAGES.unavailable],
  ["network failure", "network", MESSAGES.unavailable],
  ["429", { status: 429, body: { error: "Slow down." } }, MESSAGES.tooMany],
] as const) {
  test(`/api/me ${label} right after the password asks to retry and signs out locally`, async () => {
    const { flow, calls, session } = harness({ me: () => reply });
    assert.deepEqual(await flow.signIn("owner@example.com", "hunter22"), { step: "credentials", error });
    assert.deepEqual(calls.slice(-2), [`GET ${API}/api/me Bearer aal1`, "signOut local"]);
    assert.equal(session(), null);
  });
}

for (const [label, reply] of [
  ["that is not JSON", { status: 200 }],
  ["with a null body", { status: 200, body: null }],
  ["without an id", { status: 200, body: {} }],
  ["with a non-string id", { status: 200, body: { id: 42 } }],
  ["for another user", { status: 200, body: { id: "someone-else" } }],
] as const) {
  test(`/api/me 200 ${label} never signs in`, async () => {
    const fresh = harness({ me: () => reply });
    assert.deepEqual(await fresh.flow.signIn("owner@example.com", "hunter22"), {
      step: "credentials",
      error: MESSAGES.unavailable,
    });
    assert.equal(fresh.calls.at(-1), "signOut local");
    assert.equal(fresh.session(), null);

    const resumed = harness({ session: "aal1", me: () => reply });
    assert.deepEqual(await resumed.flow.resume(), { step: "credentials", error: MESSAGES.unavailable });
    assert.equal(resumed.session(), "aal1");
  });
}

test("a session read that fails briefly right after the password signs out locally", async () => {
  const { flow, calls, session } = harness({ sessionError: retryable(0) });
  assert.deepEqual(await flow.signIn("owner@example.com", "hunter22"), {
    step: "credentials",
    error: MESSAGES.unavailable,
  });
  assert.deepEqual(calls, ["signIn owner@example.com hunter22", "getSession", "signOut local"]);
  assert.equal(session(), null);
});

for (const { entry, run, session, refused, keeps } of [
  {
    entry: "at the password step",
    run: (flow: OwnerSignIn) => flow.signIn("owner@example.com", "hunter22"),
    session: null,
    refused: REFUSED,
    keeps: false,
  },
  {
    entry: "on resume",
    run: (flow: OwnerSignIn) => flow.resume(),
    session: "aal1",
    refused: { step: "credentials" },
    keeps: true,
  },
] as const) {
  const token = "aal1";
  const first = `GET ${API}/api/me Bearer ${token}`;
  const retry = `GET ${API}/api/me Bearer ${token}-refreshed`;
  const other = `GET ${API}/api/me Bearer ${token}-other`;
  const brief = keeps ? "keeps the session" : "signs out locally";
  const briefCalls = keeps ? [] : ["signOut local"];

  test(`a 401 ${entry} refreshes once and retries with the new token`, async () => {
    const { flow, calls, session: stored } = harness({
      session,
      me: (sent) => (sent === token ? STALE : OWNER),
    });
    assert.deepEqual(await run(flow), { step: "signedIn" });
    assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", retry]);
    assert.equal(stored(), `${token}-refreshed`);
  });

  test(`a 401 ${entry} that comes back after the refresh refuses and signs out`, async () => {
    const { flow, calls, session: stored } = harness({ session, me: () => STALE });
    assert.deepEqual(await run(flow), refused);
    assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", retry, "signOut local"]);
    assert.equal(stored(), null);
  });

  test(`a 401 ${entry} whose retry finds the API down stays put and ${brief}`, async () => {
    const { flow, calls, session: stored } = harness({
      session,
      me: (sent) => (sent === token ? STALE : { status: 503 }),
    });
    assert.deepEqual(await run(flow), { step: "credentials", error: MESSAGES.unavailable });
    assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", retry, ...briefCalls]);
    assert.equal(stored(), keeps ? `${token}-refreshed` : null);
  });

  test(`a 401 ${entry} whose refresh another tab beat retries with that tab's session`, async () => {
    const { flow, calls, session: stored } = harness({
      session,
      me: (sent) => (sent === token ? STALE : OWNER),
      refresh: DISCARDED,
      writtenDuringRefresh: `${token}-other`,
    });
    assert.deepEqual(await run(flow), { step: "signedIn" });
    assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", "getSession", other]);
    assert.equal(stored(), `${token}-other`);
  });

  test(`a 401 ${entry} that comes back for the other tab's session refuses without another refresh`, async () => {
    const replies: Reply[] = [STALE, STALE];
    const { flow, calls, session: stored } = harness({
      session,
      me: () => replies.shift() ?? "network",
      refresh: DISCARDED,
      writtenDuringRefresh: `${token}-other`,
    });
    assert.deepEqual(await run(flow), refused);
    assert.deepEqual(calls.slice(calls.indexOf(first)), [
      first,
      "refreshSession",
      "getSession",
      other,
      "signOut local",
    ]);
    assert.equal(stored(), null);
  });

  test(`a 401 ${entry} whose refresh a sign-out beat stays signed out`, async () => {
    const { flow, calls, session: stored } = harness({
      session,
      me: () => STALE,
      refresh: DISCARDED,
      writtenDuringRefresh: null,
    });
    assert.deepEqual(await run(flow), refused);
    assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", "getSession", "signOut local"]);
    assert.equal(stored(), null);
  });

  test(`a 401 ${entry} whose refresh is rejected signs out`, async () => {
    const refresh = apiError(400, "refresh_token_not_found");
    const { flow, calls, session: stored } = harness({ session, me: () => STALE, refresh });
    assert.deepEqual(await run(flow), refused);
    assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", "signOut local"]);
    assert.equal(stored(), null);
  });

  for (const [label, refresh, error] of [
    ["offline", retryable(0), MESSAGES.unavailable],
    ["answered 503", retryable(503), MESSAGES.unavailable],
    ["rate-limited", apiError(429, "over_request_rate_limit"), MESSAGES.tooMany],
  ] as const) {
    test(`a 401 ${entry} whose refresh is ${label} ${brief}`, async () => {
      const { flow, calls, session: stored } = harness({ session, me: () => STALE, refresh });
      assert.deepEqual(await run(flow), { step: "credentials", error });
      assert.deepEqual(calls.slice(calls.indexOf(first)), [first, "refreshSession", ...briefCalls]);
      assert.equal(stored(), keeps ? token : null);
    });
  }
}

test("resume starts at the form without a session, and asks nobody", async () => {
  const { flow, calls } = harness();
  assert.deepEqual(await flow.resume(), { step: "credentials" });
  assert.deepEqual(calls, ["getSession"]);
});

test("resume picks up a finished sign-in", async () => {
  const { flow, calls } = harness({ session: "aal1" });
  assert.deepEqual(await flow.resume(), { step: "signedIn" });
  assert.deepEqual(calls, ["getSession", `GET ${API}/api/me Bearer aal1`]);
});

test("resume drops a refused session quietly", async () => {
  const { flow, calls, session } = harness({
    session: "aal1",
    me: () => ({ status: 403, body: { code: "not_allowed" } }),
  });
  assert.deepEqual(await flow.resume(), { step: "credentials" });
  assert.equal(calls.at(-1), "signOut local");
  assert.equal(session(), null);

  const rejected = harness({ sessionError: apiError(400, "refresh_token_not_found") });
  assert.deepEqual(await rejected.flow.resume(), { step: "credentials" });
  assert.deepEqual(rejected.calls, ["getSession", "signOut local"]);
});

test("resume reports an outage and keeps the session", async () => {
  const api = harness({ session: "aal1", me: () => "network" });
  assert.deepEqual(await api.flow.resume(), { step: "credentials", error: MESSAGES.unavailable });
  assert.equal(api.session(), "aal1");

  const refresh = harness({ sessionError: retryable(0) });
  assert.deepEqual(await refresh.flow.resume(), { step: "credentials", error: MESSAGES.unavailable });
  assert.deepEqual(refresh.calls, ["getSession"]);
});

test("a password grant that leaves no session refuses", async () => {
  const { flow, calls } = harness({ noSessionAfterSignIn: true });
  assert.deepEqual(await flow.signIn("owner@example.com", "hunter22"), REFUSED);
  assert.deepEqual(calls, ["signIn owner@example.com hunter22", "getSession", "signOut local"]);
});

test("sign-out is local and returns to the form", async () => {
  const { flow, calls, session } = harness({ session: "aal1" });
  assert.deepEqual(await flow.signOut(), { step: "credentials" });
  assert.deepEqual(calls, ["signOut local"]);
  assert.equal(session(), null);
});

for (const [label, error] of [
  ["offline", retryable(0)],
  ["answering 500", apiError(500, "unexpected_failure")],
] as const) {
  test(`a sign-out Supabase doesn't confirm (${label}) says so, but only on Sign out`, async () => {
    const { flow, calls, session } = harness({ session: "aal1", signOut: error });
    assert.deepEqual(await flow.signOut(), { step: "credentials", error: MESSAGES.signOutUnconfirmed });
    assert.deepEqual(calls, ["signOut local"]);
    assert.equal(session(), null);

    const refused = harness({ signOut: error, me: () => ({ status: 403, body: { code: "not_allowed" } }) });
    assert.deepEqual(await refused.flow.signIn("stranger@example.com", "right-password"), REFUSED);
    const down = harness({ signOut: error, me: () => ({ status: 503 }) });
    assert.deepEqual(await down.flow.signIn("owner@example.com", "hunter22"), {
      step: "credentials",
      error: MESSAGES.unavailable,
    });
  });
}

test("onSignedOut hears only SIGNED_OUT, until unsubscribed", () => {
  const { flow, calls, emit } = harness();
  let heard = 0;
  const stop = flow.onSignedOut(() => {
    heard += 1;
  });
  emit("SIGNED_IN");
  emit("TOKEN_REFRESHED");
  emit("SIGNED_OUT");
  assert.equal(heard, 1);
  stop();
  assert.deepEqual(calls, ["subscribe", "unsubscribe"]);
});

test("the flow never logs", async () => {
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const original = methods.map((method) => console[method]);
  const logged: unknown[] = [];
  for (const method of methods) {
    console[method] = (...args: unknown[]) => logged.push(args);
  }
  try {
    const { flow } = harness();
    await flow.signIn("owner@example.com", "hunter22");
    await flow.signOut();
    await harness({ me: () => "network" }).flow.signIn("owner@example.com", "hunter22");
    await harness({ signIn: apiError(400, "invalid_credentials") }).flow.signIn("owner@example.com", "guess");
  } finally {
    methods.forEach((method, index) => {
      console[method] = original[index];
    });
  }
  assert.deepEqual(logged, []);
});
