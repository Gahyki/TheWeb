import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { format, inspect } from "node:util";
import express, { type Response as ExpressResponse, type RequestHandler } from "express";
import {
  CompactSign,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTPayload,
  SignJWT,
  UnsecuredJWT,
} from "jose";
import { createApp } from "../server/app.js";
import { createRequireOwner, parseAllowedUserIds, parseSupabaseUrl } from "../server/auth.js";
import { startApiServer } from "./apiServer.js";

const PROJECT_URL = "https://test-project.supabase.co";
const ISSUER = `${PROJECT_URL}/auth/v1`;
const OWNER_ID = "8d0f6e3c-2b1a-4c5d-9e8f-7a6b5c4d3e2f";
const STRANGER_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "5b4a3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d";
const TOKEN_REJECTED = "Sign-in token rejected.";

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
type ApiServer = Awaited<ReturnType<typeof startApiServer>>;
type LogMock = { mock: { calls: Array<{ arguments: unknown[] }> } };
type SignOptions = {
  alg?: "ES256" | "RS256" | "ES384";
  kid?: string | null;
  key?: KeyPair["privateKey"];
  issuer?: string;
  audience?: string | string[];
  subject?: string;
  expiresAt?: string | number | null;
  issuedAt?: boolean;
  crit?: string[];
};

const signingKeys = new Map<string, KeyPair>();
let strayKeys: KeyPair;
let publicJwks: JWK[];
let gate: ApiServer;
let handlerCalls = 0;

function claims(overrides: JWTPayload = {}): JWTPayload {
  return {
    role: "authenticated",
    aal: "aal2",
    session_id: SESSION_ID,
    is_anonymous: false,
    ...overrides,
  };
}

function signToken(payload: JWTPayload = claims(), options: SignOptions = {}) {
  const alg = options.alg ?? "ES256";
  const crit = options.crit ?? [];
  const header = {
    alg,
    ...(options.kid === null ? {} : { kid: options.kid ?? alg }),
    ...(crit.length ? { crit, ...Object.fromEntries(crit.map((name) => [name, true])) } : {}),
  };
  const jwt = new SignJWT(payload)
    .setProtectedHeader(header)
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? "authenticated")
    .setSubject(options.subject ?? OWNER_ID);
  if (options.issuedAt !== false) {
    jwt.setIssuedAt();
  }
  if (options.expiresAt !== null) {
    jwt.setExpirationTime(options.expiresAt ?? "1h");
  }
  const key = options.key ?? signingKeys.get(alg)?.privateKey;
  assert.ok(key);
  return jwt.sign(key, { crit: Object.fromEntries(crit.map((name) => [name, true])) });
}

function signRaw(payload: string) {
  const key = signingKeys.get("ES256")?.privateKey;
  assert.ok(key);
  return new CompactSign(new TextEncoder().encode(payload))
    .setProtectedHeader({ alg: "ES256", kid: "ES256" })
    .sign(key);
}

function rawClaims(overrides: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    ...claims(),
    sub: OWNER_ID,
    iss: ISSUER,
    aud: "authenticated",
    iat: now,
    exp: now + 3600,
    ...overrides,
  });
}

function gatedApp(options: Parameters<typeof createRequireOwner>[0]) {
  const app = express();
  app.get("/gated", createRequireOwner(options), (_request, response) => {
    handlerCalls += 1;
    response.json(response.locals.user);
  });
  return app;
}

async function callGate(server: ApiServer, authorization?: string) {
  const callsBefore = handlerCalls;
  const response = await fetch(`${server.baseUrl}/gated`, {
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
  const body: unknown = await response.json();
  await new Promise((resolve) => setImmediate(resolve));
  return { response, body, handlerRan: handlerCalls > callsBefore };
}

function logged(log: LogMock) {
  return log.mock.calls.map((call) => call.arguments);
}

function assertNoTokenInLogs(token: string, ...logs: LogMock[]) {
  const secrets = [SESSION_ID, ...token.split(".").filter((part) => part.length >= 16)];
  for (const args of logs.flatMap(logged)) {
    for (const arg of args) {
      const text = inspect(arg, { depth: Number.POSITIVE_INFINITY });
      for (const secret of secrets) {
        assert.ok(!text.includes(secret), `a log line carries token data: ${text}`);
      }
    }
  }
}

function startKeyServer(handler: RequestHandler) {
  const app = express();
  app.get("/auth/v1/.well-known/jwks.json", handler);
  return startApiServer(app);
}

before(async () => {
  for (const alg of ["ES256", "RS256", "ES384"] as const) {
    signingKeys.set(alg, await generateKeyPair(alg));
  }
  strayKeys = await generateKeyPair("ES256");
  publicJwks = await Promise.all(
    [...signingKeys].map(async ([alg, pair]) => ({
      ...(await exportJWK(pair.publicKey)),
      kid: alg,
      alg,
    })),
  );
  gate = await startApiServer(
    gatedApp({
      supabaseUrl: PROJECT_URL,
      allowedUserIds: OWNER_ID,
      keys: createLocalJWKSet({ keys: publicJwks }),
    }),
  );
});

after(async () => {
  await gate.close();
});

const SIGN_IN_REQUIRED = { error: "Sign-in required." };
const NOT_CONFIGURED = { error: "Sign-in is not configured." };
const UNAVAILABLE = { error: "Sign-in is temporarily unavailable." };

describe("sign-in gate", () => {
  const accepted: Array<[string, () => Promise<string>, string?]> = [
    ["an ES256 token", () => signToken()],
    ["a password-only aal1 token", () => signToken(claims({ aal: "aal1" }))],
    ["an RS256 token", () => signToken(claims(), { alg: "RS256" })],
    ["an audience array that includes authenticated", () => signToken(claims(), { audience: ["authenticated", "other"] })],
    ["a token without an is_anonymous claim", () => signToken(claims({ is_anonymous: undefined }))],
    ["a lowercase bearer scheme", () => signToken(), "bearer"],
    ["several spaces after the scheme", () => signToken(), "Bearer  "],
  ];

  for (const [name, makeToken, scheme = "Bearer "] of accepted) {
    test(`admits the allowlisted owner with ${name}`, async () => {
      const prefix = scheme.endsWith(" ") ? scheme : `${scheme} `;
      const { response, body, handlerRan } = await callGate(gate, `${prefix}${await makeToken()}`);
      assert.equal(response.status, 200);
      assert.deepEqual(body, { id: OWNER_ID });
      assert.ok(handlerRan);
    });
  }

  test("rejects a request with no Authorization header", async (t) => {
    const errorLog = t.mock.method(console, "error", () => {});
    const { response, body, handlerRan } = await callGate(gate);
    assert.equal(response.status, 401);
    assert.deepEqual(body, SIGN_IN_REQUIRED);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.ok(!handlerRan);
    assert.equal(errorLog.mock.callCount(), 0);
  });

  const INVALID_TOKEN = 'Bearer error="invalid_token"';
  const malformedHeaders: Array<[string, () => Promise<string>, string]> = [
    ["Basic credentials", async () => "Basic dXNlcjpwYXNz", "Bearer"],
    ["a bare scheme", async () => "Bearer", INVALID_TOKEN],
    ["two tokens", async () => "Bearer a b", INVALID_TOKEN],
    ["no scheme", async () => "token", "Bearer"],
    ["no space after the scheme", async () => `Bearer${await signToken()}`, "Bearer"],
    ["text before the scheme", async () => `X Bearer ${await signToken()}`, "Bearer"],
    ["text after the token", async () => `Bearer ${await signToken()} trailing`, INVALID_TOKEN],
  ];

  for (const [name, makeHeader, challenge] of malformedHeaders) {
    test(`rejects an Authorization header with ${name}`, async (t) => {
      const errorLog = t.mock.method(console, "error", () => {});
      const { response, body, handlerRan } = await callGate(gate, await makeHeader());
      assert.equal(response.status, 401);
      assert.deepEqual(body, SIGN_IN_REQUIRED);
      assert.equal(response.headers.get("www-authenticate"), challenge);
      assert.ok(!handlerRan);
      assert.equal(errorLog.mock.callCount(), 0);
    });
  }

  for (const aal of ["aal2", "aal1"]) {
    test(`refuses a verified ${aal} user who is not allowlisted`, async (t) => {
      const warnLog = t.mock.method(console, "warn", () => {});
      const token = await signToken(claims({ aal }), { subject: STRANGER_ID });
      const { response, body, handlerRan } = await callGate(gate, `Bearer ${token}`);
      assert.equal(response.status, 403);
      assert.deepEqual(body, { error: "This account is not allowed here.", code: "not_allowed" });
      assert.ok(!handlerRan);
      assert.deepEqual(logged(warnLog), [["Sign-in refused: user not in AUTH_ALLOWED_USER_IDS.", STRANGER_ID]]);
      assertNoTokenInLogs(token, warnLog);
    });
  }

  const rejected: Array<[string, () => Promise<string>, unknown[][]?]> = [
    ["a token that expired seconds ago", () => signToken(claims(), { expiresAt: Math.floor(Date.now() / 1000) - 2 }), []],
    ["a token without exp", () => signToken(claims(), { expiresAt: null })],
    ["a token without iat", () => signToken(claims(), { issuedAt: false })],
    ["a token without session_id", () => signToken(claims({ session_id: undefined }))],
    [
      "a token from another issuer",
      () => signToken(claims(), { issuer: "https://other.supabase.co/auth/v1" }),
      [[TOKEN_REJECTED, "ERR_JWT_CLAIM_VALIDATION_FAILED", "iss"]],
    ],
    ["a token for another audience", () => signToken(claims(), { audience: "anon" })],
    [
      "a token with an unknown kid",
      () => signToken(claims(), { kid: "rotated-away" }),
      [[TOKEN_REJECTED, "ERR_JWKS_NO_MATCHING_KEY"]],
    ],
    ["a token signed by a stray key", () => signToken(claims(), { key: strayKeys.privateKey })],
    ["an ES384 token (algorithm outside the allowlist)", () => signToken(claims(), { alg: "ES384" })],
    ["a token with an unknown critical header", () => signToken(claims(), { crit: ["x-unknown"] })],
    ["a token without a role", () => signToken(claims({ role: undefined }))],
    ["a token whose role differs only in case", () => signToken(claims({ role: "Authenticated" }))],
    ["an anon-role token", () => signToken(claims({ role: "anon" }))],
    ["a service_role token", () => signToken(claims({ role: "service_role" }))],
    ["an anonymous user's token", () => signToken(claims({ is_anonymous: true }))],
    ["a token with an empty sub", () => signToken(claims(), { subject: "" })],
    ["a token whose sub is not a string", () => signRaw(rawClaims({ sub: [OWNER_ID] }))],
    ["a token whose payload is not a JSON object", () => signRaw("[]")],
    ["a token that is not a JWT", async () => "not.a.jwt"],
    [
      "an unsigned alg=none token",
      async () =>
        new UnsecuredJWT(claims())
          .setIssuer(ISSUER)
          .setAudience("authenticated")
          .setSubject(OWNER_ID)
          .setIssuedAt()
          .setExpirationTime("1h")
          .encode(),
    ],
    [
      "a token whose payload was edited after signing",
      async () => {
        const [header, , signature] = (await signToken(claims(), { subject: STRANGER_ID })).split(".");
        return `${header}.${Buffer.from(rawClaims({})).toString("base64url")}.${signature}`;
      },
    ],
  ];

  for (const [name, makeToken, warnings] of rejected) {
    test(`rejects ${name} with 401 without logging an outage`, async (t) => {
      const errorLog = t.mock.method(console, "error", () => {});
      const warnLog = t.mock.method(console, "warn", () => {});
      const token = await makeToken();
      const { response, body, handlerRan } = await callGate(gate, `Bearer ${token}`);
      assert.equal(response.status, 401);
      assert.deepEqual(body, SIGN_IN_REQUIRED);
      assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
      assert.ok(!handlerRan);
      assert.equal(errorLog.mock.callCount(), 0);
      if (warnings) {
        assert.deepEqual(logged(warnLog), warnings);
      }
      assertNoTokenInLogs(token, errorLog, warnLog);
    });
  }

  test("rejects an HS256 token even from a key source that would verify it", async (t) => {
    const errorLog = t.mock.method(console, "error", () => {});
    const warnLog = t.mock.method(console, "warn", () => {});
    const secret = new TextEncoder().encode("a-shared-secret-an-attacker-guessed");
    const lenient = await startApiServer(
      gatedApp({ supabaseUrl: PROJECT_URL, allowedUserIds: OWNER_ID, keys: async () => secret }),
    );
    try {
      const token = await new SignJWT(claims())
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(ISSUER)
        .setAudience("authenticated")
        .setSubject(OWNER_ID)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(secret);
      const { response, body, handlerRan } = await callGate(lenient, `Bearer ${token}`);
      assert.equal(response.status, 401);
      assert.deepEqual(body, SIGN_IN_REQUIRED);
      assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
      assert.ok(!handlerRan);
      assert.equal(errorLog.mock.callCount(), 0);
      assert.deepEqual(logged(warnLog), [[TOKEN_REJECTED, "ERR_JOSE_ALG_NOT_ALLOWED"]]);
      assertNoTokenInLogs(token, warnLog);
    } finally {
      await lenient.close();
    }
  });

  test("rejects a kid-less token when several keys could match", async (t) => {
    const warnLog = t.mock.method(console, "warn", () => {});
    const strayJwk = { ...(await exportJWK(strayKeys.publicKey)), kid: "stray", alg: "ES256" };
    const ambiguous = await startApiServer(
      gatedApp({
        supabaseUrl: PROJECT_URL,
        allowedUserIds: OWNER_ID,
        keys: createLocalJWKSet({ keys: [...publicJwks, strayJwk] }),
      }),
    );
    try {
      const { response, handlerRan } = await callGate(ambiguous, `Bearer ${await signToken(claims(), { kid: null })}`);
      assert.equal(response.status, 401);
      assert.ok(!handlerRan);
      assert.deepEqual(logged(warnLog), [[TOKEN_REJECTED, "ERR_JWKS_MULTIPLE_MATCHING_KEYS"]]);
    } finally {
      await ambiguous.close();
    }
  });
});

describe("sign-in gate configuration", () => {
  const incomplete: Array<[string, Parameters<typeof createRequireOwner>[0]]> = [
    ["nothing", {}],
    ["no allowlist", { supabaseUrl: PROJECT_URL }],
    ["an empty allowlist", { supabaseUrl: PROJECT_URL, allowedUserIds: " , " }],
    ["no project URL", { allowedUserIds: OWNER_ID }],
  ];

  for (const [name, options] of incomplete) {
    test(`fails closed with 503 when configured with ${name}`, async () => {
      const server = await startApiServer(
        gatedApp({ ...options, keys: createLocalJWKSet({ keys: publicJwks }) }),
      );
      try {
        const { response, body, handlerRan } = await callGate(server, `Bearer ${await signToken()}`);
        assert.equal(response.status, 503);
        assert.deepEqual(body, NOT_CONFIGURED);
        assert.ok(!handlerRan);
      } finally {
        await server.close();
      }
    });
  }
});

describe("remote JWKS", () => {
  test("fetches keys once from the project's /auth/v1/.well-known/jwks.json", async () => {
    let keyRequests = 0;
    const keyServer = await startKeyServer((_request, response) => {
      keyRequests += 1;
      response.json({ keys: publicJwks });
    });
    const server = await startApiServer(
      gatedApp({ supabaseUrl: keyServer.baseUrl, allowedUserIds: OWNER_ID }),
    );
    try {
      const token = await signToken(claims(), { issuer: `${keyServer.baseUrl}/auth/v1` });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        assert.equal((await callGate(server, `Bearer ${token}`)).response.status, 200);
      }
      assert.equal(keyRequests, 1);
    } finally {
      await server.close();
      await keyServer.close();
    }
  });

  const outages: Array<[string, RequestHandler | "unreachable", RegExp]> = [
    [
      "is failing",
      (_request, response) => {
        response.status(500).end();
      },
      /Signing-key endpoint answered HTTP 500\./,
    ],
    [
      "redirects, even to a valid key set",
      (request, response) => {
        if (request.query.moved === undefined) {
          response.redirect(302, "?moved");
          return;
        }
        response.json({ keys: publicJwks });
      },
      /Signing-key endpoint answered HTTP 302\./,
    ],
    [
      "returns a malformed key set",
      (_request, response) => {
        response.json({ keys: "nope" });
      },
      /JSON Web Key Set malformed/,
    ],
    ["is unreachable", "unreachable", /ECONNREFUSED/],
  ];

  for (const [name, handler, cause] of outages) {
    test(`answers 503, not 401, when the key endpoint ${name}`, async (t) => {
      const errorLog = t.mock.method(console, "error", () => {});
      const keyServer = await startKeyServer(
        handler === "unreachable" ? (_request, response) => response.end() : handler,
      );
      const keyUrl = keyServer.baseUrl;
      if (handler === "unreachable") {
        await keyServer.close();
      }
      const server = await startApiServer(gatedApp({ supabaseUrl: keyUrl, allowedUserIds: OWNER_ID }));
      try {
        const token = await signToken(claims(), { issuer: `${keyUrl}/auth/v1` });
        const { response, body, handlerRan } = await callGate(server, `Bearer ${token}`);
        assert.equal(response.status, 503);
        assert.deepEqual(body, UNAVAILABLE);
        assert.ok(!handlerRan);
        assert.equal(errorLog.mock.callCount(), 1);
        const args = errorLog.mock.calls[0]?.arguments ?? [];
        assert.equal(args[0], "Sign-in key verification failed.");
        assert.match(format(...args), cause);
        assertNoTokenInLogs(token, errorLog);
      } finally {
        await server.close();
        if (handler !== "unreachable") {
          await keyServer.close();
        }
      }
    });
  }
});

describe("remote JWKS when a key refresh fails", () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const REFRESH_FAILED = "Sign-in key refresh failed; using keys fetched at";
  const ROTATED_KID = "rotated-in";

  async function startKeyGate() {
    const endpoint = { down: false, hang: false, keys: publicJwks, requests: 0 };
    const hung: ExpressResponse[] = [];
    const keyServer = await startKeyServer((_request, response) => {
      endpoint.requests += 1;
      if (endpoint.hang) {
        hung.push(response);
        return;
      }
      if (endpoint.down) {
        response.status(500).end();
        return;
      }
      response.json({ keys: endpoint.keys });
    });
    const server = await startApiServer(
      gatedApp({ supabaseUrl: keyServer.baseUrl, allowedUserIds: OWNER_ID }),
    );
    const issuer = `${keyServer.baseUrl}/auth/v1`;
    return {
      endpoint,
      call: async (options: SignOptions = {}) => {
        const token = await signToken(claims(), { issuer, ...options });
        return { ...(await callGate(server, `Bearer ${token}`)), token };
      },
      close: async () => {
        for (const response of hung) {
          response.end();
        }
        await server.close();
        await keyServer.close();
      },
    };
  }

  async function rotatedJwks() {
    const rotated = { ...(await exportJWK(strayKeys.publicKey)), kid: ROTATED_KID, alg: "ES256" };
    return [...publicJwks, rotated];
  }

  test("verifies against the cached keys once they are stale", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const errorLog = t.mock.method(console, "error", () => {});
    const warnLog = t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      const fetchedAt = new Date().toISOString();
      keyGate.endpoint.down = true;
      t.mock.timers.tick(11 * MINUTE);
      const { response, body, handlerRan, token } = await keyGate.call();
      assert.equal(response.status, 200);
      assert.deepEqual(body, { id: OWNER_ID });
      assert.ok(handlerRan);
      assert.equal(keyGate.endpoint.requests, 2);
      assert.equal(errorLog.mock.callCount(), 0);
      const warnings = logged(warnLog);
      assert.equal(warnings.length, 1);
      assert.deepEqual(warnings[0]?.slice(0, 2), [REFRESH_FAILED, fetchedAt]);
      assert.match(format(...(warnings[0] ?? [])), /HTTP 500/);
      assertNoTokenInLogs(token, warnLog);
    } finally {
      await keyGate.close();
    }
  });

  test("answers 503, not 401, for a key the cache does not have", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const errorLog = t.mock.method(console, "error", () => {});
    const warnLog = t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      keyGate.endpoint.down = true;
      t.mock.timers.tick(11 * MINUTE);
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const { response, body, handlerRan } = await keyGate.call({
          kid: ROTATED_KID,
          key: strayKeys.privateKey,
        });
        assert.equal(response.status, 503);
        assert.deepEqual(body, UNAVAILABLE);
        assert.ok(!handlerRan);
        assert.equal(keyGate.endpoint.requests, 2);
        assert.equal(warnLog.mock.callCount(), 0);
        assert.equal(errorLog.mock.callCount(), attempt);
        assert.match(format(...(logged(errorLog)[attempt - 1] ?? [])), /HTTP 500/);
      }
    } finally {
      await keyGate.close();
    }
  });

  test("answers 503 once the cached keys are over 24 hours old", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const errorLog = t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      keyGate.endpoint.down = true;
      t.mock.timers.tick(24 * HOUR - 10_000);
      assert.equal((await keyGate.call()).response.status, 200);
      for (const [step, requests] of [
        [20_000, 2],
        [30_000, 3],
      ] as const) {
        t.mock.timers.tick(step);
        const { response, body, handlerRan } = await keyGate.call();
        assert.equal(response.status, 503);
        assert.deepEqual(body, UNAVAILABLE);
        assert.ok(!handlerRan);
        assert.equal(keyGate.endpoint.requests, requests);
      }
      assert.equal(errorLog.mock.callCount(), 2);
      for (const args of logged(errorLog)) {
        assert.match(format(...args), /HTTP 500/);
      }
    } finally {
      await keyGate.close();
    }
  });

  const badTokens: Array<[string, () => SignOptions, unknown[]]> = [
    [
      "a token signed by a stray key under a cached kid",
      () => ({ kid: "ES256", key: strayKeys.privateKey }),
      [TOKEN_REJECTED, "ERR_JWS_SIGNATURE_VERIFICATION_FAILED"],
    ],
    [
      "a token for another audience",
      () => ({ audience: "anon" }),
      [TOKEN_REJECTED, "ERR_JWT_CLAIM_VALIDATION_FAILED", "aud"],
    ],
  ];

  for (const [name, signOptions, warning] of badTokens) {
    test(`still rejects ${name} with 401 when checked against cached keys`, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const errorLog = t.mock.method(console, "error", () => {});
      const warnLog = t.mock.method(console, "warn", () => {});
      const keyGate = await startKeyGate();
      try {
        assert.equal((await keyGate.call()).response.status, 200);
        keyGate.endpoint.down = true;
        t.mock.timers.tick(11 * MINUTE);
        const { response, body, handlerRan } = await keyGate.call(signOptions());
        assert.equal(response.status, 401);
        assert.deepEqual(body, SIGN_IN_REQUIRED);
        assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
        assert.ok(!handlerRan);
        assert.equal(errorLog.mock.callCount(), 0);
        const warnings = logged(warnLog);
        assert.equal(warnings[0]?.[0], REFRESH_FAILED);
        assert.deepEqual(warnings.slice(1), [warning]);
      } finally {
        await keyGate.close();
      }
    });
  }

  test("waits for a hanging key endpoint once, then skips it for 30 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const errorLog = t.mock.method(console, "error", () => {});
    const warnLog = t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      keyGate.endpoint.hang = true;
      t.mock.timers.tick(11 * MINUTE);
      assert.equal((await keyGate.call()).response.status, 200);
      assert.equal(keyGate.endpoint.requests, 2);
      assert.match(format(...(logged(warnLog)[0] ?? [])), /ERR_JWKS_TIMEOUT/);
      t.mock.timers.tick(29_000);
      const startedAt = performance.now();
      const { response, handlerRan, token } = await keyGate.call();
      assert.equal(response.status, 200);
      assert.ok(handlerRan);
      assert.ok(performance.now() - startedAt < 1000);
      assert.equal(keyGate.endpoint.requests, 2);
      assert.equal(warnLog.mock.callCount(), 1);
      keyGate.endpoint.hang = false;
      keyGate.endpoint.down = true;
      t.mock.timers.tick(2_000);
      assert.equal((await keyGate.call()).response.status, 200);
      assert.equal(keyGate.endpoint.requests, 3);
      assert.equal(warnLog.mock.callCount(), 2);
      assert.match(format(...(logged(warnLog)[1] ?? [])), /HTTP 500/);
      assert.equal(errorLog.mock.callCount(), 0);
      assertNoTokenInLogs(token, warnLog);
    } finally {
      await keyGate.close();
    }
  });

  test("goes back to fresh keys once the endpoint recovers", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.mock.method(console, "error", () => {});
    const warnLog = t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      keyGate.endpoint.down = true;
      t.mock.timers.tick(11 * MINUTE);
      assert.equal((await keyGate.call()).response.status, 200);
      assert.equal(warnLog.mock.callCount(), 1);
      keyGate.endpoint.down = false;
      keyGate.endpoint.keys = await rotatedJwks();
      t.mock.timers.tick(31_000);
      const { response, handlerRan } = await keyGate.call({ kid: ROTATED_KID, key: strayKeys.privateKey });
      assert.equal(response.status, 200);
      assert.ok(handlerRan);
      assert.equal(keyGate.endpoint.requests, 3);
      assert.equal(warnLog.mock.callCount(), 1);
    } finally {
      await keyGate.close();
    }
  });

  test("still reloads for a new kid while the endpoint is healthy", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const warnLog = t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      keyGate.endpoint.keys = await rotatedJwks();
      t.mock.timers.tick(31_000);
      const { response, handlerRan } = await keyGate.call({ kid: ROTATED_KID, key: strayKeys.privateKey });
      assert.equal(response.status, 200);
      assert.ok(handlerRan);
      assert.equal(keyGate.endpoint.requests, 2);
      assert.equal(warnLog.mock.callCount(), 0);
    } finally {
      await keyGate.close();
    }
  });

  test("still reloads for a new kid soon after rejecting a token", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const warnLog = t.mock.method(console, "warn", () => {});
    const keyGate = await startKeyGate();
    try {
      assert.equal((await keyGate.call()).response.status, 200);
      t.mock.timers.tick(29_000);
      const rejected = await keyGate.call({ kid: "unknown", key: strayKeys.privateKey });
      assert.equal(rejected.response.status, 401);
      assert.equal(keyGate.endpoint.requests, 1);
      keyGate.endpoint.keys = await rotatedJwks();
      t.mock.timers.tick(2_000);
      const { response, handlerRan } = await keyGate.call({ kid: ROTATED_KID, key: strayKeys.privateKey });
      assert.equal(response.status, 200);
      assert.ok(handlerRan);
      assert.equal(keyGate.endpoint.requests, 2);
      assert.deepEqual(logged(warnLog), [[TOKEN_REJECTED, "ERR_JWKS_NO_MATCHING_KEY"]]);
    } finally {
      await keyGate.close();
    }
  });
});

describe("GET /api/me", () => {
  test("returns the signed-in owner's id, uncached", async () => {
    const api = await startApiServer(
      createApp({
        env: { SUPABASE_URL: PROJECT_URL, AUTH_ALLOWED_USER_IDS: OWNER_ID },
        authKeys: createLocalJWKSet({ keys: publicJwks }),
      }),
    );
    try {
      const response = await fetch(`${api.baseUrl}/api/me`, {
        headers: { Authorization: `Bearer ${await signToken()}` },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { id: OWNER_ID });
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal((await fetch(`${api.baseUrl}/api/me`)).status, 401);
    } finally {
      await api.close();
    }
  });

  test("fails closed without configuration while public endpoints stay open", async () => {
    const api = await startApiServer(createApp({ env: {} }));
    try {
      assert.equal((await fetch(`${api.baseUrl}/api/me`)).status, 503);
      const health = await fetch(`${api.baseUrl}/api/health`, {
        headers: { Authorization: "Bearer not-a-token" },
      });
      assert.equal(health.status, 200);
    } finally {
      await api.close();
    }
  });

  const URL_NOT_VALID = "SUPABASE_URL must be a valid URL.";
  const URL_NOT_HTTPS = "SUPABASE_URL must use https (http is allowed only for loopback hosts).";
  const IDS_NOT_VALID = "AUTH_ALLOWED_USER_IDS must be a comma-separated list of Supabase user ids.";
  const malformed: Array<[string, NodeJS.ProcessEnv, string[]]> = [
    ["a SUPABASE_URL with no scheme", { SUPABASE_URL: "test-project.supabase.co" }, [URL_NOT_VALID]],
    ["a plain-http SUPABASE_URL", { SUPABASE_URL: "http://test-project.supabase.co" }, [URL_NOT_HTTPS]],
    ["an email in AUTH_ALLOWED_USER_IDS", { AUTH_ALLOWED_USER_IDS: "owner@example.com" }, [IDS_NOT_VALID]],
    ["a quoted id in AUTH_ALLOWED_USER_IDS", { AUTH_ALLOWED_USER_IDS: `"${OWNER_ID}"` }, [IDS_NOT_VALID]],
    [
      "both settings malformed",
      { SUPABASE_URL: "test-project.supabase.co", AUTH_ALLOWED_USER_IDS: "owner@example.com" },
      [URL_NOT_VALID, IDS_NOT_VALID],
    ],
  ];

  for (const [name, settings, reasons] of malformed) {
    test(`fails closed with ${name}, logs each reason once, and keeps public endpoints open`, async (t) => {
      const errorLog = t.mock.method(console, "error", () => {});
      const api = await startApiServer(
        createApp({
          env: {
            SUPABASE_URL: PROJECT_URL,
            AUTH_ALLOWED_USER_IDS: OWNER_ID,
            PROFILE_BIRTH_YEAR: "1990",
            PROFILE_BIRTH_MONTH: "6",
            ...settings,
          },
          authKeys: createLocalJWKSet({ keys: publicJwks }),
        }),
      );
      try {
        const me = await fetch(`${api.baseUrl}/api/me`, {
          headers: { Authorization: `Bearer ${await signToken()}` },
        });
        assert.equal(me.status, 503);
        assert.deepEqual(await me.json(), NOT_CONFIGURED);
        for (const path of ["/api/health", "/api/age"]) {
          assert.equal((await fetch(`${api.baseUrl}${path}`)).status, 200, path);
        }
        assert.deepEqual(
          logged(errorLog),
          reasons.map((reason) => ["Sign-in is not configured.", reason]),
        );
      } finally {
        await api.close();
      }
    });
  }
});

describe("parseSupabaseUrl", () => {
  test("normalizes to the origin", () => {
    assert.equal(parseSupabaseUrl("https://abc.supabase.co/")?.href, "https://abc.supabase.co/");
    assert.equal(parseSupabaseUrl("https://abc.supabase.co/rest/v1")?.href, "https://abc.supabase.co/");
  });

  test("treats unset as unconfigured", () => {
    assert.equal(parseSupabaseUrl(undefined), undefined);
    assert.equal(parseSupabaseUrl(""), undefined);
  });

  test("allows plain http only for loopback hosts (Supabase CLI local dev)", () => {
    for (const url of ["http://127.0.0.1:54321", "http://localhost:54321", "http://[::1]:54321"]) {
      assert.ok(parseSupabaseUrl(url), url);
    }
    assert.throws(() => parseSupabaseUrl("http://abc.supabase.co"), /https/);
    assert.throws(() => parseSupabaseUrl("ftp://abc.supabase.co"), /https/);
    assert.throws(() => parseSupabaseUrl("http://127.0.0.1.nip.io"), /https/);
    assert.throws(() => parseSupabaseUrl("http://0.0.0.0:54321"), /https/);
  });

  test("rejects values that are not URLs", () => {
    assert.throws(() => parseSupabaseUrl("abc.supabase.co"), /valid URL/);
  });
});

describe("parseAllowedUserIds", () => {
  test("treats unset or blank as unconfigured", () => {
    for (const value of [undefined, "", " , "]) {
      assert.equal(parseAllowedUserIds(value), undefined);
    }
  });

  test("parses a comma-separated list, ignoring case and spaces", () => {
    assert.deepEqual(
      parseAllowedUserIds(` ${OWNER_ID.toUpperCase()} , ${STRANGER_ID}`),
      new Set([OWNER_ID, STRANGER_ID]),
    );
  });

  test("rejects entries that are not user ids", () => {
    for (const value of [`${OWNER_ID},owner@example.com`, `x${OWNER_ID}`, `${OWNER_ID}0`]) {
      assert.throws(() => parseAllowedUserIds(value), /AUTH_ALLOWED_USER_IDS/, value);
    }
  });
});
