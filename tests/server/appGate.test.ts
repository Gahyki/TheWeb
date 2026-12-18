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
import { APP_PAGES, type AppPage } from "../../server/appPages.js";
import { BUILD_DIRS, SANDBOX_CSP, SITE_CSP } from "../../server/appGate.js";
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
const LANDING = "<!doctype html><title>Site</title><p>the site's page</p>";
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

/** A sandbox build and the site's page in a fresh folder, with files beside them that must never be served. */
async function sandboxBuild() {
  const root = await mkdtemp(join(tmpdir(), "sandbox-gate-"));
  const dir = join(root, "sandbox");
  const appDir = join(root, "app");
  await mkdir(join(dir, "sandbox-assets"), { recursive: true });
  await mkdir(appDir);
  await writeFile(join(dir, "index.html"), PAGE);
  await writeFile(join(dir, "sandbox-assets", "x.js"), SCRIPT);
  await writeFile(join(dir, "sandbox-assets", ".hidden"), NOTES);
  await writeFile(join(dir, "notes.txt"), NOTES);
  await writeFile(join(appDir, "index.html"), LANDING);
  await writeFile(join(appDir, "notes.txt"), NOTES);
  await writeFile(join(root, "secret.txt"), SECRET);
  const builds = { sandboxDir: dir, appDir };
  return { root, dir, builds, empty: join(root, "empty"), remove: () => rm(root, { recursive: true, force: true }) };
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
const PREMIUM_EMAIL = "premium@example.com";
const REFUSED: Case[] = [
  { role: "owner", email: OTHER },
  { role: "member", email: OWNER_EMAIL },
  { role: "premium", email: OWNER_EMAIL },
  { role: "admin", email: OTHER },
  { email: OWNER_EMAIL },
  { role: "owner", email: OWNER_EMAIL, twoFactorVerified: false },
  { role: "owner", email: OWNER_EMAIL, twoFactorEnabled: false },
  { role: "member", email: MEMBER_EMAIL, twoFactorVerified: false },
  { role: "member", email: MEMBER_EMAIL, twoFactorEnabled: null },
  { role: "member", email: MEMBER_EMAIL, expired: true },
  { role: "premium", email: PREMIUM_EMAIL, twoFactorVerified: false },
];
const ALLOWED: Case[] = [
  { role: "owner", email: OWNER_EMAIL },
  { role: "premium", email: PREMIUM_EMAIL },
  { role: "member", email: MEMBER_EMAIL },
];

function assertGateHeaders(reply: Reply, label: string, csp = SANDBOX_CSP) {
  assert.equal(reply.headers["content-security-policy"], csp, label);
  assert.equal(reply.headers["x-robots-tag"], "noindex", label);
  assert.equal(reply.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()", label);
  assert.equal(reply.headers["x-content-type-options"], "nosniff", label);
}

function assertToSignIn(reply: Reply, label: string) {
  assert.equal(reply.status, 302, label);
  assert.equal(reply.headers.location, "/sign-in", label);
  assert.equal(reply.headers["cache-control"], "no-store", label);
  assert.equal(reply.body, "", label);
  assertGateHeaders(reply, label);
}

const PAGES = ["/", "/sandbox", "/sandbox-assets/x.js", "/x", "/index.html", "/sandbox/", "/sandbox-assets/missing.js", "/system", "/void", "/apiary"];
/** Paths no page is at, for any account. */
const NO_PAGE = [
  "/x",
  "/index.html",
  "/notes.txt",
  "/sandbox/",
  "/sandbox/index.html",
  "/SANDBOX",
  "/Sandbox-Assets/x.js",
  "/sandbox-assets/missing.js",
  "/system",
  "/sign-in",
  "/void",
  "/apiary",
];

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

describe("the gate", () => {
  const db = emptyMemoryDb();
  const signedIn = rowsFor(db);
  let build: Awaited<ReturnType<typeof sandboxBuild>>;
  let api: Awaited<ReturnType<typeof startApiServer>>;
  let unbuilt: Awaited<ReturnType<typeof startApiServer>>;

  before(async () => {
    build = await sandboxBuild();
    api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), ...build.builds }));
    unbuilt = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), sandboxDir: build.empty, appDir: build.empty }));
  });
  after(async () => {
    await api.close();
    await unbuilt.close();
    await build.remove();
  });

  test("sends anyone signed out to /sign-in, with none of its files", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of PAGES) {
        for (const cookie of [undefined, "theme=dark"]) {
          const reply = await raw(api.baseUrl, path, { method, headers: cookie ? { cookie } : {} });
          assertToSignIn(reply, `${method} ${path} ${cookie}`);
        }
      }
    }
  });

  test("sends every account /api/me refuses to /sign-in, and lets in the owner, premium accounts and members", async (t) => {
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
      // The landing is the site's page, under the site's CSP; the sandbox keeps its own.
      for (const [path, body, csp] of [
        ["/", LANDING, SITE_CSP],
        ["/sandbox", PAGE, SANDBOX_CSP],
      ]) {
        const page = await raw(api.baseUrl, path, { headers: { cookie } });
        assert.equal(page.status, 200, `${label} ${path}`);
        assert.equal(page.body, body, `${label} ${path}`);
        assert.match(String(page.headers["content-type"]), /^text\/html/, `${label} ${path}`);
        assert.equal(page.headers["cache-control"], "no-store", `${label} ${path}`);
        assertGateHeaders(page, `${label} ${path}`, csp);
        const head = await raw(api.baseUrl, path, { method: "HEAD", headers: { cookie } });
        assert.equal(head.status, 200, `${label} ${path}`);
        assert.equal(head.body, "", `${label} ${path}`);
      }

      const script = await raw(api.baseUrl, "/sandbox-assets/x.js", { headers: { cookie } });
      assert.equal(script.status, 200, label);
      assert.equal(script.body, SCRIPT, label);
      assert.match(String(script.headers["content-type"]), /javascript/, label);
      assert.equal(script.headers["cache-control"], "no-store", label);
      assertGateHeaders(script, label);
      // Rechecking a held copy still meets the gate.
      const validators: Record<string, string>[] = [
        { "if-none-match": String(script.headers.etag) },
        { "if-modified-since": String(script.headers["last-modified"]) },
      ];
      for (const kept of validators) {
        assertToSignIn(await raw(api.baseUrl, "/sandbox-assets/x.js", { headers: kept }), `${label} signed out ${JSON.stringify(kept)}`);
      }

      for (const path of NO_PAGE) {
        const missing = await raw(api.baseUrl, path, { headers: { cookie } });
        assert.equal(missing.status, 404, `${label} ${path}`);
        assert.equal(missing.headers["cache-control"], "no-store", `${label} ${path}`);
        assert.equal(missing.body, "Not found.", `${label} ${path}`);
        assertGateHeaders(missing, `${label} ${path}`);
      }
    }
  });

  test("agrees with /api/me on every account", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const account of [...REFUSED, ...ALLOWED]) {
      const cookie = signedIn(account);
      const me = await raw(api.baseUrl, "/api/me", { headers: { cookie } });
      for (const path of ["/", "/sandbox"]) {
        const page = await raw(api.baseUrl, path, { headers: { cookie } });
        assert.equal(page.status === 200, me.status === 200, `${JSON.stringify(account)} ${path}`);
      }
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

  test("never redirects /sign-in to itself, signed in or not", async () => {
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const headers of [{}, { cookie }] as Record<string, string>[]) {
      const reply = await raw(api.baseUrl, "/sign-in", { headers });
      assert.equal(reply.status, 404);
      assert.equal(reply.headers.location, undefined);
      assert.equal(reply.body, "Not found.");
    }
  });

  test("answers only GET and HEAD, signed in or not", async () => {
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const headers of [{}, { cookie }] as Record<string, string>[]) {
        for (const path of ["/", "/sandbox", "/sandbox-assets/x.js"]) {
          const reply = await raw(api.baseUrl, path, { method, headers });
          assert.equal(reply.status, 404, `${method} ${path}`);
          assert.ok(![PAGE, SCRIPT, LANDING].some((file) => reply.body.includes(file)), `${method} ${path}`);
          assertGateHeaders(reply, `${method} ${path}`);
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
      createApp({ env: { ...env, TRUST_PROXY_HOPS: "1" }, authDatabase: memoryAdapter(db), ...build.builds }),
    );
    try {
      for (const baseUrl of [api.baseUrl, proxied.baseUrl]) {
        for (const headers of forged) {
          const label = `${baseUrl} ${JSON.stringify(headers)}`;
          for (const path of ["/", "/sandbox", "/sandbox-assets/x.js"]) {
            assertToSignIn(await raw(baseUrl, path, { headers }), `${label} ${path}`);
          }
          assert.equal((await raw(baseUrl, "/", { headers: { ...headers, cookie } })).body, LANDING, label);
          assert.equal((await raw(baseUrl, "/sandbox", { headers: { ...headers, cookie } })).body, PAGE, label);
        }
      }
    } finally {
      await proxied.close();
    }
  });

  test("without its builds, still sends anyone signed out to /sign-in, and is 503 for each missing one after the check", async () => {
    for (const path of ["/", "/sandbox", "/sandbox-assets/x.js"]) {
      assertToSignIn(await raw(unbuilt.baseUrl, path), path);
    }
    const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
    for (const [path, text] of [
      ["/", "The app isn't built."],
      ["/sandbox", "The sandbox isn't built."],
      ["/sandbox-assets/x.js", "The sandbox isn't built."],
      ["/x", "Not found."],
    ]) {
      const reply = await raw(unbuilt.baseUrl, path, { headers: { cookie } });
      assert.equal(reply.status, text === "Not found." ? 404 : 503, path);
      assert.equal(reply.body, text, path);
      assert.equal(reply.headers["cache-control"], "no-store", path);
      assertGateHeaders(reply, path);
    }
    // Each page needs only its own build.
    const halves = [
      await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), sandboxDir: build.empty, appDir: build.builds.appDir })),
      await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), sandboxDir: build.dir, appDir: build.empty })),
    ];
    try {
      const [noSandbox, noApp] = halves;
      assert.equal((await raw(noSandbox.baseUrl, "/", { headers: { cookie } })).body, LANDING);
      assert.equal((await raw(noSandbox.baseUrl, "/sandbox", { headers: { cookie } })).status, 503);
      assert.equal((await raw(noApp.baseUrl, "/sandbox", { headers: { cookie } })).body, PAGE);
      assert.equal((await raw(noApp.baseUrl, "/", { headers: { cookie } })).status, 503);
    } finally {
      await Promise.all(halves.map((half) => half.close()));
    }
  });

  test("with no builds given, serves the ones BUILD_DIRS names under the working directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "gate-defaults-"));
    const from = process.cwd();
    try {
      await mkdir(join(root, BUILD_DIRS.appDir), { recursive: true });
      await mkdir(join(root, BUILD_DIRS.sandboxDir), { recursive: true });
      await writeFile(join(root, BUILD_DIRS.appDir, "index.html"), LANDING);
      await writeFile(join(root, BUILD_DIRS.sandboxDir, "index.html"), PAGE);
      process.chdir(root);
      const app = createApp({ env, authDatabase: memoryAdapter(db) });
      process.chdir(from);
      const defaults = await startApiServer(app);
      try {
        const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
        assert.equal((await raw(defaults.baseUrl, "/", { headers: { cookie } })).body, LANDING);
        assert.equal((await raw(defaults.baseUrl, "/sandbox", { headers: { cookie } })).body, PAGE);
      } finally {
        await defaults.close();
      }
    } finally {
      process.chdir(from);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("the gate when sign-in is down", () => {
  let build: Awaited<ReturnType<typeof sandboxBuild>>;
  before(async () => {
    build = await sandboxBuild();
  });
  after(() => build.remove());

  test("is 503 without configuration, and 503 when the session can't be read", async (t) => {
    t.mock.method(console, "error", () => {});
    const off = await startApiServer(createApp({ env: {}, ...build.builds }));
    const down = await startApiServer(
      createApp({
        env,
        ...build.builds,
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
        for (const path of ["/", "/sandbox", "/void"]) {
          const reply = await raw(server.baseUrl, path, { headers: cookie ? { cookie } : {} });
          assert.equal(reply.status, 503, `${cookie} ${path}`);
          assert.equal(reply.body, "Sign-in is unavailable.", `${cookie} ${path}`);
          assert.equal(reply.headers["cache-control"], "no-store", `${cookie} ${path}`);
          assert.equal(reply.headers.location, undefined, `${cookie} ${path}`);
        }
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
      createApp({ env: { ...env, APP_ORIGIN: site, BETTER_AUTH_URL: site }, authDatabase: database, ...build.builds }),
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

describe("the gate after a real sign-in", () => {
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
  const page = (cookie: string, path = "/") => raw(api.baseUrl, path, { headers: { cookie } });

  before(async () => {
    build = await sandboxBuild();
    const settings = parseAuthConfig(env);
    assert.ok("config" in settings);
    scriptAuth = createAuth(settings.config, memoryAdapter(db), "script");
    api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), ...build.builds }));
    await createOwner(scriptAuth, OWNER_EMAIL, OWNER_PASSWORD);
  });
  after(async () => {
    await api.close();
    await build.remove();
  });

  test("a password-only session is sent to /sign-in; password and code open it; sign-out closes it", async () => {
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
    assert.equal(opened.body, LANDING);
    assert.equal((await page(cookie, "/sandbox")).body, PAGE);

    assert.equal((await post("/sign-out", {}, cookie)).status, 200);
    assertToSignIn(await page(cookie), "signed out");
    assertToSignIn(await page(cookie, "/sandbox"), "signed out, /sandbox");
  });
});

describe("each page's minimum role", () => {
  const db = emptyMemoryDb();
  const signedIn = rowsFor(db);
  let build: Awaited<ReturnType<typeof sandboxBuild>>;
  before(async () => {
    build = await sandboxBuild();
  });
  after(() => build.remove());

  test("a page, its files and its menu item open only from its minimum role up, and the landing for every account", async () => {
    const accounts = {
      owner: signedIn({ role: "owner", email: OWNER_EMAIL }),
      premium: signedIn({ role: "premium", email: PREMIUM_EMAIL }),
      member: signedIn({ role: "member", email: MEMBER_EMAIL }),
    };
    const sandbox = (minimumRole: AppPage["minimumRole"]): AppPage[] => [
      { path: "/sandbox", label: "Sandbox", description: "Its card's line.", minimumRole },
    ];
    const cases: [string, AppPage[], Record<keyof typeof accounts, boolean>][] = [
      ["member", sandbox("member"), { owner: true, premium: true, member: true }],
      ["premium", sandbox("premium"), { owner: true, premium: true, member: false }],
      ["owner", sandbox("owner"), { owner: true, premium: false, member: false }],
      ["no pages", [], { owner: false, premium: false, member: false }],
    ];
    for (const [minimum, appPages, opens] of cases) {
      const api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), ...build.builds, appPages }));
      try {
        for (const [who, cookie] of Object.entries(accounts) as [keyof typeof accounts, string][]) {
          const label = `${minimum}: ${who}`;
          assert.equal((await raw(api.baseUrl, "/", { headers: { cookie } })).body, LANDING, label);
          for (const [path, body] of [
            ["/sandbox", PAGE],
            ["/sandbox-assets/x.js", SCRIPT],
          ]) {
            const reply = await raw(api.baseUrl, path, { headers: { cookie } });
            assert.equal(reply.status, opens[who] ? 200 : 404, `${label} ${path}`);
            assert.equal(reply.body, opens[who] ? body : "Not found.", `${label} ${path}`);
            assertGateHeaders(reply, `${label} ${path}`);
          }
          const me = await raw(api.baseUrl, "/api/me", { headers: { cookie } });
          const card = { href: "/sandbox", label: "Sandbox", description: "Its card's line." };
          assert.deepEqual(JSON.parse(me.body).menu, opens[who] ? [card] : [], label);
        }
        // Signed out, every path is the same 302, so none tells which pages exist.
        for (const path of ["/", "/sandbox", "/sandbox-assets/x.js"]) {
          assertToSignIn(await raw(api.baseUrl, path), `${minimum}: signed out ${path}`);
        }
      } finally {
        await api.close();
      }
    }
  });

  test("every page in APP_PAGES opens for the owner, so none is listed without its route and build in the gate", async () => {
    const api = await startApiServer(createApp({ env, authDatabase: memoryAdapter(db), ...build.builds }));
    try {
      const cookie = signedIn({ role: "owner", email: OWNER_EMAIL });
      for (const { path } of APP_PAGES) {
        assert.equal((await raw(api.baseUrl, path, { headers: { cookie } })).status, 200, path);
      }
    } finally {
      await api.close();
    }
  });
});
