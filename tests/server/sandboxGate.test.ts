import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createApp } from "../../server/app.js";
import { parseAuthConfig } from "../../server/authConfig.js";
import { createAuth } from "../../server/betterAuth.js";
import { SANDBOX_CSP } from "../../server/sandbox.js";
import { beginTotpEnrollment, createOwner, finishTotpEnrollment } from "../../scripts/ownerSetup.js";
import { startApiServer } from "../helpers/apiServer.js";
import {
  authEnv,
  cookieHeader,
  cookiesOf,
  emptyMemoryDb,
  ORIGIN,
  OWNER_EMAIL,
  OWNER_PASSWORD,
  totpCode,
} from "../helpers/authHarness.js";
import { cspDirectives } from "../helpers/csp.js";
import { interceptedMemory, MEMBER_EMAIL } from "./registrationHarness.js";

const env = authEnv();
const DAY = 24 * 60 * 60_000;
const PAGE = "<!doctype html><title>Sandbox</title><p>sandbox page</p>";
const SCRIPT = "console.log('sandbox script');";
const NOTES = "notes outside sandbox-assets";
const SECRET = "a file beside the sandbox build";

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/** One request with the path exactly as given (fetch would tidy `..` away), and any Host. */
function raw(baseUrl: string, path: string, { method = "GET", headers = {} }: { method?: string; headers?: Record<string, string> } = {}) {
  const url = new URL(baseUrl);
  return new Promise<Reply>((resolve, reject) => {
    const request = httpRequest({ host: url.hostname, port: url.port, path, method, headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** A sandbox build in a fresh folder, with a file beside it that must never be served. */
async function sandboxBuild() {
  const root = await mkdtemp(join(tmpdir(), "sandbox-gate-"));
  const dir = join(root, "sandbox");
  await mkdir(join(dir, "sandbox-assets"), { recursive: true });
  await writeFile(join(dir, "index.html"), PAGE);
  await writeFile(join(dir, "sandbox-assets", "x.js"), SCRIPT);
  await writeFile(join(dir, "sandbox-assets", ".hidden"), NOTES);
  await writeFile(join(dir, "notes.txt"), NOTES);
  await writeFile(join(root, "secret.txt"), SECRET);
  return { root, dir, empty: join(root, "empty"), remove: () => rm(root, { recursive: true, force: true }) };
}

/** The session cookie Better Auth would set for `token`, signed with `secret`. */
const sessionCookie = (token: string, name = "better-auth.session_token", secret = env.BETTER_AUTH_SECRET ?? "") =>
  `${name}=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;

type Case = { role?: unknown; email: string; twoFactorEnabled?: boolean | null; twoFactorVerified?: boolean; expired?: boolean };

/** Writes a user and a live session the way Better Auth stores them; returns the session cookie. */
function rowsFor(db: ReturnType<typeof emptyMemoryDb>) {
  let id = 0;
  return ({ role, email, twoFactorEnabled = true, twoFactorVerified = true, expired = false }: Case) => {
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
}

const OTHER = "someone@example.com";
const REFUSED: Case[] = [
  { role: "owner", email: OTHER },
  { role: "member", email: OWNER_EMAIL },
  { role: "admin", email: OTHER },
  { email: OWNER_EMAIL },
  { role: "owner", email: OWNER_EMAIL, twoFactorVerified: false },
  { role: "owner", email: OWNER_EMAIL, twoFactorEnabled: false },
  { role: "member", email: MEMBER_EMAIL, twoFactorVerified: false },
  { role: "member", email: MEMBER_EMAIL, twoFactorEnabled: null },
  { role: "member", email: MEMBER_EMAIL, expired: true },
];
const ALLOWED: Case[] = [
  { role: "owner", email: OWNER_EMAIL },
  { role: "member", email: MEMBER_EMAIL },
];

function assertSandboxHeaders(reply: Reply, label: string) {
  assert.equal(reply.headers["content-security-policy"], SANDBOX_CSP, label);
  assert.equal(reply.headers["x-robots-tag"], "noindex", label);
  assert.equal(reply.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()", label);
  assert.equal(reply.headers["x-content-type-options"], "nosniff", label);
}

function assertToSignIn(reply: Reply, label: string) {
  assert.equal(reply.status, 302, label);
  assert.equal(reply.headers.location, "/void", label);
  assert.equal(reply.headers["cache-control"], "no-store", label);
  assert.equal(reply.body, "", label);
  assertSandboxHeaders(reply, label);
}

const PAGES = ["/", "/sandbox-assets/x.js", "/x", "/index.html", "/sandbox-assets/missing.js", "/system", "/apiary"];

test("the sandbox's CSP allows only its own files, nothing inline, no plugins, base or framing", () => {
  const directives = cspDirectives(SANDBOX_CSP);
  const pinned = ["default-src", "script-src", "style-src", "connect-src", "form-action", "object-src", "base-uri", "frame-ancestors"];
  assert.deepEqual(Object.fromEntries(pinned.map((name) => [name, directives.get(name)])), {
    "default-src": "'self'",
    "script-src": "'self'",
    "style-src": "'self'",
    "connect-src": "'self'",
    "form-action": "'self'",
    "object-src": "'none'",
    "base-uri": "'none'",
    "frame-ancestors": "'none'",
  });
  for (const [name, sources] of directives) {
    for (const source of sources.split(" ").filter(Boolean)) {
      assert.ok(source === "'self'" || source === "'none'" || (name === "img-src" && source === "data:"), `${name} ${source}`);
    }
  }
});

describe("the sandbox", () => {
  const db = emptyMemoryDb();
  const signedIn = rowsFor(db);
  let build: Awaited<ReturnType<typeof sandboxBuild>>;
  let api: Awaited<ReturnType<typeof startApiServer>>;
  let unbuilt: Awaited<ReturnType<typeof startApiServer>>;

  before(async () => {
    build = await sandboxBuild();
    api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), sandboxDir: build.dir }));
    unbuilt = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), sandboxDir: build.empty }));
  });
  after(async () => {
    await api.close();
    await unbuilt.close();
    await build.remove();
  });

  test("sends anyone signed out to /void, with none of its files", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of PAGES) {
        for (const cookie of [undefined, "theme=dark"]) {
          const reply = await raw(api.baseUrl, path, { method, headers: cookie ? { cookie } : {} });
          assertToSignIn(reply, `${method} ${path} ${cookie}`);
        }
      }
    }
  });

  test("sends every account /api/me refuses to /void, and lets in the owner and members", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const account of REFUSED) {
      const cookie = signedIn(account);
      for (const path of PAGES) {
        assertToSignIn(await raw(api.baseUrl, path, { headers: { cookie } }), `${JSON.stringify(account)} ${path}`);
      }
    }
    for (const account of ALLOWED) {
      const cookie = signedIn(account);
      const label = JSON.stringify(account);
      const page = await raw(api.baseUrl, "/", { headers: { cookie } });
      assert.equal(page.status, 200, label);
      assert.equal(page.body, PAGE, label);
      assert.match(String(page.headers["content-type"]), /^text\/html/, label);
      assert.equal(page.headers["cache-control"], "no-store", label);
      assertSandboxHeaders(page, label);
      const head = await raw(api.baseUrl, "/", { method: "HEAD", headers: { cookie } });
      assert.equal(head.status, 200, label);
      assert.equal(head.body, "", label);

      const script = await raw(api.baseUrl, "/sandbox-assets/x.js", { headers: { cookie } });
      assert.equal(script.status, 200, label);
      assert.equal(script.body, SCRIPT, label);
      assert.match(String(script.headers["content-type"]), /javascript/, label);
      assert.equal(script.headers["cache-control"], "no-store", label);
      assertSandboxHeaders(script, label);
      // Rechecking a held copy still meets the gate.
      const validators: Record<string, string>[] = [
        { "if-none-match": String(script.headers.etag) },
        { "if-modified-since": String(script.headers["last-modified"]) },
      ];
      for (const kept of validators) {
        assertToSignIn(await raw(api.baseUrl, "/sandbox-assets/x.js", { headers: kept }), `${label} signed out ${JSON.stringify(kept)}`);
      }

      for (const path of ["/x", "/index.html", "/sandbox-assets/missing.js", "/system", "/void", "/apiary"]) {
        const missing = await raw(api.baseUrl, path, { headers: { cookie } });
        assert.equal(missing.status, 404, `${label} ${path}`);
        assert.equal(missing.headers["cache-control"], "no-store", `${label} ${path}`);
        assert.equal(missing.body, "Not found.", `${label} ${path}`);
        assertSandboxHeaders(missing, `${label} ${path}`);
      }
    }
  });

  test("agrees with /api/me on every account", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const account of [...REFUSED, ...ALLOWED]) {
      const cookie = signedIn(account);
      const me = await raw(api.baseUrl, "/api/me", { headers: { cookie } });
      const page = await raw(api.baseUrl, "/", { headers: { cookie } });
      assert.equal(page.status === 200, me.status === 200, JSON.stringify(account));
    }
  });

  test("serves no file outside sandbox-assets, however the path is spelled", async () => {
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const path of [
      "/notes.txt",
      "/sandbox-assets/../notes.txt",
      "/sandbox-assets/%2e%2e/notes.txt",
      "/sandbox-assets/..%2fnotes.txt",
      "/sandbox-assets/%2E%2E%2Fnotes.txt",
      "/sandbox-assets/../../secret.txt",
      "/sandbox-assets/%2e%2e/%2e%2e/secret.txt",
      "/sandbox-assets/..%5c..%5csecret.txt",
      "/sandbox-assets/.hidden",
      "/sandbox-assets/%2ehidden",
      "/sandbox-assets/",
      "/sandbox-assets",
      "/sandbox-assets//x.js/",
      "/sandbox-assets/x.js%00",
      "//sandbox-assets/x.js",
    ]) {
      const reply = await raw(api.baseUrl, path, { headers: { cookie } });
      assert.ok([400, 404].includes(reply.status), `${path} answered ${reply.status}`);
      assert.ok(!reply.body.includes(NOTES) && !reply.body.includes(SECRET) && !reply.body.includes(SCRIPT), path);
      assert.equal(reply.headers.location, undefined, path);
    }
  });

  test("never redirects /void to itself, signed in or not", async () => {
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const headers of [{}, { cookie }] as Record<string, string>[]) {
      const reply = await raw(api.baseUrl, "/void", { headers });
      assert.equal(reply.status, 404);
      assert.equal(reply.headers.location, undefined);
      assert.equal(reply.body, "Not found.");
    }
  });

  test("answers only GET and HEAD, signed in or not", async () => {
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const headers of [{}, { cookie }] as Record<string, string>[]) {
        for (const path of ["/", "/sandbox-assets/x.js"]) {
          const reply = await raw(api.baseUrl, path, { method, headers });
          assert.equal(reply.status, 404, `${method} ${path}`);
          assert.ok(!reply.body.includes(PAGE) && !reply.body.includes(SCRIPT), `${method} ${path}`);
          assertSandboxHeaders(reply, `${method} ${path}`);
        }
      }
    }
  });

  test("leaves /api to the API's JSON 404", async () => {
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const path of ["/api", "/api/", "/api/x", "/API/x", "/api/sandbox-assets/x.js"]) {
      for (const headers of [{}, { cookie }] as Record<string, string>[]) {
        const reply = await raw(api.baseUrl, path, { headers });
        assert.equal(reply.status, 404, path);
        assert.deepEqual(JSON.parse(reply.body), { error: "Not found." }, path);
        assert.notEqual(reply.headers["content-security-policy"], SANDBOX_CSP, path);
      }
    }
  });

  test("decides the same whatever Host or X-Forwarded-Host says", async () => {
    const cookie = signedIn({ role: "member", email: MEMBER_EMAIL });
    const hosts = ["app.gahyki.com", "www.gahyki.com", "app.localhost:4176", "site.localhost:4176"];
    const forged = hosts.flatMap((host): Record<string, string>[] => [
      { host },
      { "x-forwarded-host": host },
      { host, "x-forwarded-host": host },
    ]);
    const proxied = await startApiServer(
      createApp({ env: { ...env, TRUST_PROXY_HOPS: "1" }, authDatabase: memoryAdapter(db), sandboxDir: build.dir }),
    );
    try {
      for (const baseUrl of [api.baseUrl, proxied.baseUrl]) {
        for (const headers of forged) {
          const label = `${baseUrl} ${JSON.stringify(headers)}`;
          for (const path of ["/", "/sandbox-assets/x.js"]) {
            assertToSignIn(await raw(baseUrl, path, { headers }), `${label} ${path}`);
          }
          assert.equal((await raw(baseUrl, "/", { headers: { ...headers, cookie } })).body, PAGE, label);
        }
      }
    } finally {
      await proxied.close();
    }
  });

  test("without its build, still sends anyone signed out to /void, and is 503 after the check", async () => {
    for (const path of ["/", "/sandbox-assets/x.js"]) {
      assertToSignIn(await raw(unbuilt.baseUrl, path), path);
    }
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const path of ["/", "/sandbox-assets/x.js", "/x"]) {
      const reply = await raw(unbuilt.baseUrl, path, { headers: { cookie } });
      assert.equal(reply.status, 503, path);
      assert.equal(reply.body, "The sandbox isn't built.", path);
      assert.equal(reply.headers["cache-control"], "no-store", path);
      assertSandboxHeaders(reply, path);
    }
  });
});

describe("the sandbox when sign-in is down", () => {
  let build: Awaited<ReturnType<typeof sandboxBuild>>;
  before(async () => {
    build = await sandboxBuild();
  });
  after(() => build.remove());

  test("is 503 without configuration, and 503 when the session can't be read", async (t) => {
    t.mock.method(console, "error", () => {});
    const off = await startApiServer(createApp({ env: {}, sandboxDir: build.dir }));
    const down = await startApiServer(
      createApp({
        env,
        sandboxDir: build.dir,
        authDatabase: interceptedMemory(emptyMemoryDb(), (_method, input, call) =>
          input.model === "session" ? Promise.reject(new Error("Connection terminated unexpectedly")) : call(),
        ),
      }),
    );
    try {
      for (const [server, cookie] of [
        [off, undefined],
        [off, sessionCookie("token-1")],
        [down, sessionCookie("token-1")],
      ] as const) {
        const reply = await raw(server.baseUrl, "/", { headers: cookie ? { cookie } : {} });
        assert.equal(reply.status, 503, cookie);
        assert.equal(reply.body, "Sign-in is unavailable.", cookie);
        assert.equal(reply.headers["cache-control"], "no-store", cookie);
        assert.equal(reply.headers.location, undefined, cookie);
      }
    } finally {
      await off.close();
      await down.close();
    }
  });

  test("a made-up or badly signed cookie under any name makes no adapter reads (no session lookup)", async () => {
    const site = "https://app.example";
    let reads = 0;
    const database = interceptedMemory(emptyMemoryDb(), (_method, _input, call) => {
      reads += 1;
      return call();
    });
    const api = await startApiServer(
      createApp({ env: { ...env, APP_ORIGIN: site, BETTER_AUTH_URL: site }, authDatabase: database, sandboxDir: build.dir }),
    );
    try {
      for (const cookie of [
        "better-auth.session_token=x",
        "__Secure-better-auth.session_token=x",
        "__Secure-better-auth.session_token=x.forged",
        sessionCookie("x", "__Secure-better-auth.session_token", "another secret of the same kind!"),
        "__Secure-better-auth.two_factor=x",
        "__Secure-better-auth.session_data=x",
      ]) {
        const before = reads;
        assertToSignIn(await raw(api.baseUrl, "/", { headers: { cookie } }), cookie);
        assert.equal(reads, before, cookie);
      }
      // Validly signed, so the session lookup runs, and finds no such session.
      const before = reads;
      assertToSignIn(await raw(api.baseUrl, "/", { headers: { cookie: sessionCookie("x", "__Secure-better-auth.session_token") } }), "signed");
      assert.ok(reads > before);
    } finally {
      await api.close();
    }
  });
});

describe("the sandbox after a real sign-in", () => {
  const db = emptyMemoryDb();
  let build: Awaited<ReturnType<typeof sandboxBuild>>;
  let api: Awaited<ReturnType<typeof startApiServer>>;
  let scriptAuth: ReturnType<typeof createAuth>;
  let ip = 0;
  const post = (path: string, body: unknown, cookie?: string) => {
    ip += 1;
    return fetch(`${api.baseUrl}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "x-forwarded-for": `198.51.100.${ip}`,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  };
  const page = (cookie: string) => raw(api.baseUrl, "/", { headers: { cookie } });

  before(async () => {
    build = await sandboxBuild();
    const settings = parseAuthConfig(env);
    assert.ok("config" in settings);
    scriptAuth = createAuth(settings.config, memoryAdapter(db), "script");
    api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), sandboxDir: build.dir }));
    await createOwner(scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
  });
  after(async () => {
    await api.close();
    await build.remove();
  });

  test("a password-only session is sent to /void; password and code open it; sign-out closes it", async () => {
    const passwordOnly = await post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    assert.equal(passwordOnly.status, 200);
    assertToSignIn(await page(cookieHeader(cookiesOf(passwordOnly))), "password only");

    const enrollment = await beginTotpEnrollment(scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
    await finishTotpEnrollment(scriptAuth, enrollment, () => totpCode(enrollment.totpURI));
    const first = await post("/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    assert.equal((await first.json()).twoFactorRedirect, true);
    assertToSignIn(await page(cookieHeader(cookiesOf(first))), "pending code step");
    const second = await post("/two-factor/verify-totp", { code: totpCode(enrollment.totpURI) }, cookieHeader(cookiesOf(first)));
    assert.equal(second.status, 200);
    const cookie = cookieHeader(cookiesOf(second));
    const opened = await page(cookie);
    assert.equal(opened.status, 200);
    assert.equal(opened.body, PAGE);

    assert.equal((await post("/sign-out", {}, cookie)).status, 200);
    assertToSignIn(await page(cookie), "signed out");
  });
});
