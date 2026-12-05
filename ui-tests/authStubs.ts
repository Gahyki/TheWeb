import { test as base, expect, type Page, type Request, type Route } from "@playwright/test";

/** The key getSupabase stores the session under: `sb-<project ref>-auth-token`. */
export const STORAGE_KEY = "sb-test-project-auth-token";
export const PUBLISHABLE_KEY = "sb_publishable_test";

export const OWNER = {
  id: "5d0c1b9e-6f0a-4c39-9d36-2f8f4b7c1a01",
  email: "owner@example.com",
  password: "correct horse battery staple",
};
/** Unsigned stand-in for a password sign-in's (aal1) access token: only these stubs read its claims. */
export function jwt(now = Math.floor(Date.now() / 1000)): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    sub: OWNER.id,
    aud: "authenticated",
    role: "authenticated",
    aal: "aal1",
    amr: [{ method: "password", timestamp: now }],
    session_id: "c4a7e1f0-2b3c-4d5e-8f90-a1b2c3d4e5f6",
    iat: now,
    exp: now + 3600,
  };
  return `${encode({ alg: "ES256", typ: "JWT" })}.${encode(claims)}.c2ln`;
}

/** The `aal` claim of a `Bearer <jwt>` header, or null for anything else. */
export function aalOf(authorization: string | null | undefined): string | null {
  const payload = authorization?.match(/^Bearer [^.]+\.([^.]+)\.[^.]+$/)?.[1];
  if (!payload) {
    return null;
  }
  try {
    const { aal } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { aal?: unknown };
    return typeof aal === "string" ? aal : null;
  } catch {
    return null;
  }
}

/** A stub reply; "abort" fails the request like a network error. */
export type Reply =
  | { status: number; json?: unknown; body?: string; contentType?: string }
  | "abort";

/** One logged request, with the headers the tests pin. */
export type Logged = {
  method: string;
  path: string;
  search: string;
  authorization: string | null;
  apikey: string | null;
  body: unknown;
};

/** Error body in Supabase Auth's unversioned shape. */
export function authError(status: number, errorCode: string, msg: string): Reply {
  return { status, json: { code: status, error_code: errorCode, msg } };
}

export type AuthStub = {
  requests: Logged[];
  me: Logged[];
  unexpected: string[];
  session: () => Session;
  token?: (body: { email?: string; password?: string }) => Promise<Reply | undefined> | Reply | undefined;
  refresh?: (body: { refresh_token?: string }) => Reply;
  logoutReply?: () => Reply | undefined;
  meReply?: (aal: string | null) => Reply | undefined;
};

export type Session = {
  access_token: string;
  token_type: string;
  expires_in: number;
  expires_at: number;
  refresh_token: string;
  user: object;
};

async function reply(route: Route, response: Reply) {
  if (response === "abort") {
    await route.abort("failed");
    return;
  }
  await route.fulfill({
    status: response.status,
    contentType: response.contentType ?? "application/json",
    body: response.json === undefined ? (response.body ?? "") : JSON.stringify(response.json),
  });
}

async function log(request: Request): Promise<Logged> {
  const url = new URL(request.url());
  const headers = await request.allHeaders();
  let body: unknown = null;
  const raw = request.postData();
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }
  return {
    method: request.method(),
    path: url.pathname,
    search: url.search,
    authorization: headers.authorization ?? null,
    apikey: headers.apikey ?? null,
    body,
  };
}

/** Routes Supabase Auth and /api/me for `page`; anything else Supabase is refused and logged. */
export async function stubAuth(page: Page): Promise<AuthStub> {
  const user = () => ({
    id: OWNER.id,
    aud: "authenticated",
    role: "authenticated",
    email: OWNER.email,
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: {},
    created_at: "2026-01-01T00:00:00Z",
  });
  const session = (): Session => ({
    access_token: jwt(),
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: "refresh-password",
    user: user(),
  });
  const stub: AuthStub = { requests: [], me: [], unexpected: [], session };

  await page.route(/^https:\/\/[^/]+\.supabase\.co\//, async (route) => {
    stub.unexpected.push(`${route.request().method()} ${route.request().url()}`);
    await route.abort("failed");
  });
  await page.routeWebSocket(/supabase\.co/, async (socket) => {
    stub.unexpected.push(`WebSocket ${socket.url()}`);
    await socket.close();
  });

  await page.route(/^https:\/\/test-project\.supabase\.co\/auth\/v1\//, async (route) => {
    const entry = await log(route.request());
    stub.requests.push(entry);
    const { method, path, search } = entry;
    const params = new URLSearchParams(search);
    const body = (entry.body ?? {}) as Record<string, unknown>;

    if (method === "POST" && path === "/auth/v1/token" && params.get("grant_type") === "password") {
      const override = await stub.token?.(body as { email?: string; password?: string });
      if (override) {
        await reply(route, override);
      } else if (body.email === OWNER.email && body.password === OWNER.password) {
        await reply(route, { status: 200, json: session() });
      } else {
        await reply(route, authError(400, "invalid_credentials", "Invalid login credentials"));
      }
      return;
    }
    const refresh = params.get("grant_type") === "refresh_token" ? stub.refresh : undefined;
    if (method === "POST" && path === "/auth/v1/token" && refresh) {
      await reply(route, refresh(body as { refresh_token?: string }));
      return;
    }
    if (method === "POST" && path === "/auth/v1/logout" && params.get("scope") === "local") {
      const override = stub.logoutReply?.();
      if (override) {
        await reply(route, override);
      } else {
        await route.fulfill({ status: 204 });
      }
      return;
    }
    stub.unexpected.push(`${method} ${path}${search}`);
    await route.abort("failed");
  });

  await page.route("**/api/me", async (route) => {
    const entry = await log(route.request());
    stub.me.push(entry);
    const aal = aalOf(entry.authorization);
    const override = stub.meReply?.(aal);
    if (override) {
      await reply(route, override);
    } else if (aal === "aal1") {
      await reply(route, { status: 200, json: { id: OWNER.id } });
    } else {
      await reply(route, { status: 401, json: { error: "Sign-in required." } });
    }
  });

  return stub;
}

/** `test` with the stubs on for every test; an unmatched Supabase call or a page error fails it. */
export const test = base.extend<{ auth: AuthStub }>({
  auth: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const auth = await stubAuth(page);
      await use(auth);
      expect(auth.unexpected, "unstubbed Supabase requests").toEqual([]);
      expect(errors.filter((message) => !message.includes("WebSocket")), "page errors").toEqual([]);
    },
    { auto: true },
  ],
});
