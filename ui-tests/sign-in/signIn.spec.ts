import { expect, type Locator, type Page, type Route } from "@playwright/test";
import {
  type AuthStub,
  aalOf,
  authError,
  jwt,
  OWNER,
  PUBLISHABLE_KEY,
  type Reply,
  STORAGE_KEY,
  type Session,
  stubAuth,
  test,
} from "../authStubs";
import { clickSun, recordPageLoads, sessionItems, waitForArrival, waitForSunPhase } from "../helpers";

const REFUSED = "Sign-in failed.";
const UNAVAILABLE = "Sign-in is unavailable.";
const TOO_MANY = "Too many attempts. Try again later.";
const UNCONFIRMED = "Supabase didn't confirm the sign-out. This sign-in may stay valid on the server until it expires.";

async function stubSections(page: Page) {
  await page.route("**/api/github", (route) =>
    route.fulfill({ json: { repos: [], contributions: null } }),
  );
  await page.route("**/api/age", (route) => route.fulfill({ json: { age: 26 } }));
}

test.beforeEach(async ({ page }) => {
  await stubSections(page);
});

async function openSignIn(page: Page) {
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  return dialog;
}

async function submitPassword(dialog: Locator, password = OWNER.password) {
  await dialog.getByLabel("Email").fill(OWNER.email);
  await dialog.getByLabel("Password").fill(password);
  await dialog.getByRole("button", { name: "Sign in" }).click();
}

async function openVoid(page: Page) {
  await page.goto("/void");
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  return dialog;
}

async function toSignedIn(page: Page) {
  const dialog = await openSignIn(page);
  await submitPassword(dialog);
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  return dialog;
}

async function storedSession(page: Page) {
  return page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);
}

const routes = (auth: AuthStub) => auth.requests.map(({ method, path, search }) => `${method} ${path}${search}`);

test("the owner signs in with the password, one request at a time", async ({ page, auth }) => {
  const logs: string[] = [];
  page.on("console", (message) => logs.push(message.text()));
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  auth.token = async () => {
    await held;
    return undefined;
  };

  const dialog = await openSignIn(page);
  await submitPassword(dialog);
  const submit = dialog.getByRole("button", { name: "Sign in" });
  await expect(submit).toBeDisabled();
  await expect(submit).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Signing in…");
  await dialog.locator("form").evaluate((form) => (form as HTMLFormElement).requestSubmit());
  await submit.press("Enter");
  await submit.click({ force: true });
  await dialog.getByLabel("Password").press("Enter");
  release();

  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(page).toHaveURL("/void");

  expect(routes(auth)).toEqual(["POST /auth/v1/token?grant_type=password"]);
  const [token] = auth.requests;
  expect(token.body).toMatchObject({ email: OWNER.email, password: OWNER.password });
  expect(token.apikey).toBe(PUBLISHABLE_KEY);
  expect(token.authorization).toBe(`Bearer ${PUBLISHABLE_KEY}`);
  const stored = JSON.parse((await storedSession(page)) ?? "null") as Session | null;
  expect(aalOf(`Bearer ${stored?.access_token}`)).toBe("aal1");
  expect(auth.me.map((request) => [request.path, request.authorization])).toEqual([
    ["/api/me", `Bearer ${stored?.access_token}`],
  ]);
  expect(logs.filter((text) => text.includes("eyJ") || text.includes(OWNER.password))).toEqual([]);
});

test("a wrong password keeps the email and re-asks for the password", async ({ page, auth }) => {
  const dialog = await openSignIn(page);
  const email = dialog.getByLabel("Email");
  const password = dialog.getByLabel("Password");
  await submitPassword(dialog, "not the password");

  await expect(dialog.getByRole("alert")).toHaveText(REFUSED);
  await expect(email).toHaveValue(OWNER.email);
  await expect(email).toHaveAccessibleDescription(REFUSED);
  await expect(password).toHaveValue("");
  await expect(password).toHaveAttribute("aria-invalid", "true");
  await expect(password).toHaveAccessibleDescription(REFUSED);
  await expect(password).toBeFocused();
  expect(routes(auth)).toEqual(["POST /auth/v1/token?grant_type=password"]);
  expect(auth.me).toEqual([]);
  expect(await storedSession(page)).toBeNull();
});

test("a rate limit says to wait, keeps what was typed, and leaves focus where it was", async ({ page, auth }) => {
  auth.token = () => authError(429, "over_request_rate_limit", "Request rate limit reached");
  const dialog = await openSignIn(page);
  await submitPassword(dialog);

  await expect(dialog.getByRole("alert")).toHaveText(TOO_MANY);
  const password = dialog.getByLabel("Password");
  await expect(password).toHaveValue(OWNER.password);
  await expect(password).not.toHaveAttribute("aria-invalid", "true");
  await expect(password).toHaveAccessibleDescription(TOO_MANY);
  const submit = dialog.getByRole("button", { name: "Sign in" });
  await expect(submit).toBeEnabled();
  await expect(submit).toBeFocused();
  await expect(submit).toHaveAccessibleDescription(TOO_MANY);

  await password.press("Enter");
  await expect.poll(() => routes(auth)).toHaveLength(2);
  await expect(submit).toBeEnabled();
  await expect(dialog.getByRole("alert")).toHaveText(TOO_MANY);
  await expect(password).toBeFocused();
  expect(auth.me).toEqual([]);
});

for (const [label, token, me] of [
  ["a network failure", "abort", undefined],
  ["a non-JSON 502", { status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" }, undefined],
  ["a JSON 503", authError(503, "unexpected_failure", "Down"), undefined],
  ["an unconfigured /api/me", undefined, { status: 503, json: { error: "Sign-in is not configured." } }],
  ["an unreachable /api/me", undefined, "abort"],
] satisfies [string, Reply | undefined, Reply | undefined][]) {
  test(`${label} says sign-in is unavailable and leaves no session stored`, async ({ page, auth }) => {
    auth.token = () => token;
    auth.meReply = () => me;
    const dialog = await openSignIn(page);
    await submitPassword(dialog);
    await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
    await expect(dialog.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    const submit = dialog.getByRole("button", { name: "Sign in" });
    await expect(submit).toBeEnabled();
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAccessibleDescription(UNAVAILABLE);
    expect(routes(auth)).toEqual([
      "POST /auth/v1/token?grant_type=password",
      ...(me ? ["POST /auth/v1/logout?scope=local"] : []),
    ]);
    expect(await storedSession(page)).toBeNull();
  });
}

test("after a brief /api/me error, Sign in sends the password again and signs in", async ({
  page,
  auth,
}) => {
  auth.meReply = () => (auth.me.length === 1 ? { status: 503, json: { error: "Sign-in is not configured." } } : undefined);
  const dialog = await openSignIn(page);
  await submitPassword(dialog);
  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  expect(await storedSession(page)).toBeNull();

  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  expect(routes(auth)).toEqual([
    "POST /auth/v1/token?grant_type=password",
    "POST /auth/v1/logout?scope=local",
    "POST /auth/v1/token?grant_type=password",
  ]);
});

test("a sign-in that throws, here saving the session, says unavailable and re-enables the form", async ({
  page,
}) => {
  await page.addInitScript((key) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name: string, value: string) {
      if (name === key) {
        throw new DOMException("Storage is full.", "QuotaExceededError");
      }
      setItem.call(this, name, value);
    };
  }, STORAGE_KEY);
  const dialog = await openVoid(page);
  await submitPassword(dialog);

  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  await expect(dialog.getByRole("status")).toHaveText("");
  await expect(dialog.getByRole("button", { name: "Sign in" })).toBeEnabled();
  await expect(dialog.getByLabel("Password")).toHaveValue(OWNER.password);
});

for (const [label, verdict, refreshes] of [
  [
    "a user off the allowlist",
    { status: 403, json: { error: "This account is not allowed here.", code: "not_allowed" } },
    [],
  ],
  [
    "a token the API rejects, even refreshed,",
    { status: 401, json: { error: "Sign-in required." } },
    ["POST /auth/v1/token?grant_type=refresh_token"],
  ],
] as const) {
  test(`${label} looks like a wrong password and is signed out locally`, async ({ page, auth }) => {
    auth.meReply = () => verdict;
    auth.refresh = () => ({ status: 200, json: auth.session() });
    const dialog = await openSignIn(page);
    await submitPassword(dialog);

    await expect(dialog.getByRole("alert")).toHaveText(REFUSED);
    const password = dialog.getByLabel("Password");
    await expect(password).toHaveValue("");
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    await expect.poll(() => routes(auth)).toEqual([
      "POST /auth/v1/token?grant_type=password",
      ...refreshes,
      "POST /auth/v1/logout?scope=local",
    ]);
    expect(aalOf(auth.requests.at(-1)?.authorization)).toBe("aal1");
    expect(auth.me).toHaveLength(1 + refreshes.length);
    expect(await storedSession(page)).toBeNull();
  });
}

test("signing out says so, then returns to the form and clears the session", async ({ page, auth }) => {
  const dialog = await toSignedIn(page);
  const logout = /^https:\/\/test-project\.supabase\.co\/auth\/v1\/logout\?/;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    logout,
    async (route) => {
      await held;
      await route.fallback();
    },
    { times: 1 },
  );
  const sent = page.waitForRequest(logout);
  await dialog.getByRole("button", { name: "Sign out" }).click();
  await sent;
  await expect(dialog.getByRole("status")).toHaveText("Signing out…");
  release();

  await expect(dialog.getByLabel("Email")).toBeFocused();
  await expect(dialog.getByLabel("Password")).toHaveValue("");
  await expect(dialog.getByRole("status")).toHaveText("");
  expect(routes(auth).at(-1)).toBe("POST /auth/v1/logout?scope=local");
  expect(aalOf(auth.requests.at(-1)?.authorization)).toBe("aal1");
  expect(await storedSession(page)).toBeNull();
  await expect(page).toHaveURL("/void");
});

test("a sign-out in another tab says so here and leaves focus where it was", async ({ page, context }) => {
  const dialog = await toSignedIn(page);
  const tab = page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true });
  await tab.focus();

  const other = await context.newPage();
  await stubSections(other);
  const otherAuth = await stubAuth(other);
  await other.goto("/void");
  await waitForSunPhase(other, "formed");
  await other.getByRole("dialog", { name: "Sign in" }).getByRole("button", { name: "Sign out" }).click();
  expect(otherAuth.unexpected).toEqual([]);
  await other.close();

  await expect(dialog.getByRole("status")).toHaveText("Signed out.");
  await expect(dialog.getByLabel("Email")).toBeVisible();
  await expect(tab).toBeFocused();
});

test("a session check still in flight says so", async ({ page }) => {
  await toSignedIn(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/me", async (route) => {
    await held;
    await route.fallback();
  });
  await page.reload();
  await waitForSunPhase(page, "formed");

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByRole("status")).toHaveText("Checking the session…");
  release();
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
});

async function storeExpiredSession(page: Page, auth: AuthStub): Promise<Session> {
  const issuedAt = Math.floor(Date.now() / 1000) - 3660;
  const expired = {
    ...auth.session(),
    access_token: jwt(issuedAt),
    expires_at: issuedAt + 3600,
    refresh_token: "refresh-expired",
  };
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    STORAGE_KEY,
    JSON.stringify(expired),
  ]);
  return expired;
}

test("a returning owner's expired session refreshes once and signs in", async ({ page, auth }) => {
  const expired = await storeExpiredSession(page, auth);
  let refreshed: Session | undefined;
  auth.refresh = () => {
    refreshed = auth.session();
    return { status: 200, json: refreshed };
  };
  await page.goto("/void");
  await waitForSunPhase(page, "formed");

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  expect(routes(auth)).toEqual(["POST /auth/v1/token?grant_type=refresh_token"]);
  expect(auth.requests[0].body).toEqual({ refresh_token: expired.refresh_token });
  expect(refreshed?.access_token).not.toBe(expired.access_token);
  expect(auth.me.map((request) => request.authorization)).toEqual([`Bearer ${refreshed?.access_token}`]);
});

test("a signed-in owner's session with under two minutes left renews in the background", async ({ page, auth }) => {
  await page.addInitScript(
    ([key, session, secondsLeft]) => {
      const expiresAt = Math.floor(Date.now() / 1000) + secondsLeft;
      localStorage.setItem(key, JSON.stringify({ ...session, expires_at: expiresAt }));
    },
    [STORAGE_KEY, auth.session(), 115] as const,
  );
  auth.refresh = () => ({ status: 200, json: { ...auth.session(), refresh_token: "refresh-renewed" } });
  await page.goto("/void");
  await waitForSunPhase(page, "formed");

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  await expect.poll(() => routes(auth)).toEqual(["POST /auth/v1/token?grant_type=refresh_token"]);
  await expect
    .poll(async () => (JSON.parse((await storedSession(page)) ?? "null") as Session | null)?.refresh_token)
    .toBe("refresh-renewed");
});

test("a returning owner whose refresh is refused gets the form, with no error", async ({ page, auth }) => {
  await storeExpiredSession(page, auth);
  auth.refresh = () => authError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
  const dialog = await openVoid(page);

  await expect(dialog.getByRole("alert")).toHaveCount(0);
  expect(routes(auth)).toEqual(["POST /auth/v1/token?grant_type=refresh_token"]);
  expect(auth.me).toEqual([]);
  expect(await storedSession(page)).toBeNull();
});

async function storeSignedInSession(page: Page, auth: AuthStub): Promise<Session> {
  const session = auth.session();
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [
    STORAGE_KEY,
    JSON.stringify(session),
  ]);
  return session;
}

const UNAUTHORIZED: Reply = { status: 401, json: { error: "Sign-in required." } };

const refreshSent = (auth: AuthStub) => auth.requests.some((request) => request.search === "?grant_type=refresh_token");

test("a returning owner whose unexpired token the API turns down refreshes it once and stays signed in", async ({
  page,
  auth,
}) => {
  const stored = await storeSignedInSession(page, auth);
  const renewed = {
    ...auth.session(),
    access_token: jwt(Math.floor(Date.now() / 1000) + 1),
    refresh_token: "refresh-renewed",
  };
  auth.refresh = () => ({ status: 200, json: renewed });
  auth.meReply = () => (refreshSent(auth) ? undefined : UNAUTHORIZED);
  await page.goto("/void");
  await waitForSunPhase(page, "formed");

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  await expect(dialog.getByLabel("Email")).toHaveCount(0);
  expect(routes(auth)).toEqual(["POST /auth/v1/token?grant_type=refresh_token"]);
  expect(auth.requests[0].body).toEqual({ refresh_token: stored.refresh_token });
  expect(renewed.access_token).not.toBe(stored.access_token);
  expect(auth.me.map((request) => request.authorization)).toEqual([
    `Bearer ${stored.access_token}`,
    `Bearer ${renewed.access_token}`,
  ]);
  const saved = JSON.parse((await storedSession(page)) ?? "null") as Session | null;
  expect([saved?.access_token, saved?.refresh_token]).toEqual([renewed.access_token, renewed.refresh_token]);
});

test("a returning owner whose refresh another tab beats carries on with that tab's session", async ({ page, auth }) => {
  const stored = await storeSignedInSession(page, auth);
  const otherTab = {
    ...auth.session(),
    access_token: jwt(Math.floor(Date.now() / 1000) + 1),
    refresh_token: "refresh-other-tab",
  };
  auth.refresh = () => ({ status: 200, json: { ...auth.session(), refresh_token: "refresh-discarded" } });
  auth.meReply = () => (refreshSent(auth) ? undefined : UNAUTHORIZED);
  await page.route(/grant_type=refresh_token/, async (route) => {
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [STORAGE_KEY, JSON.stringify(otherTab)]);
    await route.fallback();
  });
  await page.goto("/void");
  await waitForSunPhase(page, "formed");

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeFocused();
  expect(routes(auth)).toEqual(["POST /auth/v1/token?grant_type=refresh_token"]);
  expect(auth.me.map((request) => request.authorization)).toEqual([
    `Bearer ${stored.access_token}`,
    `Bearer ${otherTab.access_token}`,
  ]);
  const saved = JSON.parse((await storedSession(page)) ?? "null") as Session | null;
  expect(saved?.refresh_token).toBe(otherTab.refresh_token);
});

test("a returning owner whose token the API turns down, and whose refresh is refused, gets the form, with no error", async ({
  page,
  auth,
}) => {
  const stored = await storeSignedInSession(page, auth);
  auth.refresh = () => authError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
  auth.meReply = () => UNAUTHORIZED;
  const dialog = await openVoid(page);

  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => routes(auth)).toEqual([
    "POST /auth/v1/token?grant_type=refresh_token",
    "POST /auth/v1/logout?scope=local",
  ]);
  expect(auth.requests[0].body).toEqual({ refresh_token: stored.refresh_token });
  expect(auth.me).toHaveLength(1);
  expect(await storedSession(page)).toBeNull();
});

test("a returning signed-in owner lands on Sign out, which says they are signed in, on every open", async ({
  page,
  auth,
}) => {
  await storeSignedInSession(page, auth);
  await page.goto("/void");
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await expect(signOut).toHaveAccessibleDescription("Signed in.");

  await page.keyboard.press("Escape");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expect(signOut).toBeFocused();
  await expect(signOut).toHaveAccessibleDescription("Signed in.");
});

test.describe("in full motion", () => {
  test.use({ reducedMotion: "no-preference", viewport: { width: 960, height: 600 } });

  test("a returning signed-in owner's sun click lands on Sign out, which says they are signed in", async ({
    page,
    auth,
  }) => {
    test.setTimeout(240_000);
    await storeSignedInSession(page, auth);
    await page.goto("/system");
    await waitForArrival(page, "overview", 90_000);
    await clickSun(page);
    await waitForSunPhase(page, "formed", 90_000);

    const signOut = page.getByRole("dialog", { name: "Sign in" }).getByRole("button", { name: "Sign out" });
    await expect(signOut).toBeFocused();
    await expect(signOut).toHaveAccessibleDescription("Signed in.");
  });
});

test("a sign-out that throws says so beside the signed-in line and keeps focus on Sign out", async ({
  page,
  auth,
}) => {
  await storeSignedInSession(page, auth);
  await page.addInitScript((key) => {
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (name: string) {
      if (name === key) {
        throw new DOMException("The operation is insecure.", "SecurityError");
      }
      removeItem.call(this, name);
    };
  }, STORAGE_KEY);
  await page.goto("/void");
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  const signOut = dialog.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeFocused();
  await signOut.click();

  await expect(dialog.getByRole("alert")).toHaveText(UNAVAILABLE);
  await expect(dialog.getByRole("status")).toHaveText("Signed in.");
  await expect(signOut).toBeEnabled();
  await expect(signOut).toBeFocused();
  await expect(signOut).toHaveAccessibleDescription(`Signed in. ${UNAVAILABLE}`);
});

for (const [label, logout] of [
  ["answering 500", authError(500, "unexpected_failure", "Down")],
  ["unreachable", "abort"],
] satisfies [string, Reply][]) {
  test(`a sign-out Supabase doesn't confirm (${label}) still signs out here and says so`, async ({ page, auth }) => {
    await storeSignedInSession(page, auth);
    auth.logoutReply = () => logout;
    await page.goto("/void");
    await waitForSunPhase(page, "formed");
    const dialog = page.getByRole("dialog", { name: "Sign in" });
    const signOut = dialog.getByRole("button", { name: "Sign out" });
    await expect(signOut).toBeFocused();
    await signOut.click();

    await expect(dialog.getByRole("alert")).toHaveText(UNCONFIRMED);
    const email = dialog.getByLabel("Email");
    await expect(email).toBeFocused();
    await expect(email).toHaveAccessibleDescription(UNCONFIRMED);
    await expect(dialog.getByRole("status")).toHaveText("");
    expect(routes(auth)).toEqual(["POST /auth/v1/logout?scope=local"]);
    expect(await storedSession(page)).toBeNull();
  });
}

test("a link carrying tokens in its URL signs nobody in", async ({ page, auth }) => {
  const tokens = new URLSearchParams({
    access_token: jwt(),
    refresh_token: "refresh-link",
    expires_in: "3600",
    token_type: "bearer",
  });
  await page.goto(`/void#${tokens}`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeFocused();
  expect(routes(auth)).toEqual([]);
  expect(auth.me).toEqual([]);
  expect(await storedSession(page)).toBeNull();
});

const SIGN_IN_CHUNK = /SignInDialog/;

function chunkFailures(page: Page) {
  const failures: string[] = [];
  page.on("requestfailed", (request) => {
    if (SIGN_IN_CHUNK.test(request.url())) {
      failures.push(request.url());
    }
  });
  return failures;
}

async function blockSessionStorage(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window, "sessionStorage", {
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
  });
}

async function sessionStorageError(page: Page) {
  return page.evaluate(() => {
    try {
      return typeof sessionStorage;
    } catch (error) {
      return (error as DOMException).name;
    }
  });
}

async function expectEmptyHoleAndWorkingPage(page: Page) {
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("navigation", { name: "Sections" }).getByText("Experience", { exact: true }).click();
  await expect(page).toHaveURL("/experience");
  await waitForArrival(page, "saturn");
  await expect(page.locator("canvas")).toHaveCount(1);
}

async function reopenToForm(page: Page) {
  await page.keyboard.press("Escape");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
}

test("a sign-in chunk that fails once reloads the page once, back into the black hole and its form", async ({
  page,
}) => {
  const loads = recordPageLoads(page);
  await page.route(SIGN_IN_CHUNK, (route) => route.abort(), { times: 1 });
  const loaded = page.waitForResponse(SIGN_IN_CHUNK);
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await loaded;
  await waitForSunPhase(page, "formed");

  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeFocused();
  await expect(page).toHaveURL("/void");
  expect(loads).toEqual(["/system", "/void"]);
  expect(await sessionItems(page)).toEqual({});
});

test("a sign-in chunk that keeps failing reloads the page once, then leaves the black hole empty and the page working", async ({
  page,
}) => {
  const loads = recordPageLoads(page);
  const failures = chunkFailures(page);
  await page.route(SIGN_IN_CHUNK, (route) => route.abort());
  await page.goto("/void", { waitUntil: "commit" });
  await expect.poll(() => failures.length, { message: "failed before and after the reload", timeout: 20_000 }).toBe(2);
  await waitForSunPhase(page, "formed");
  expect(await sessionItems(page)).toEqual({ "signIn:chunkReload": "1" });

  await expectEmptyHoleAndWorkingPage(page);
  expect(failures).toHaveLength(2);
  expect(loads).toEqual(["/void", "/void"]);
});

test("offline, a sign-in chunk that fails leaves the black hole empty and never reloads; back online, the next open shows the form", async ({
  page,
  context,
}) => {
  const loads = recordPageLoads(page);
  const failures = chunkFailures(page);
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await context.setOffline(true);
  await clickSun(page);
  await expect.poll(() => failures.length, "the chunk failed").toBe(1);
  await waitForSunPhase(page, "formed");
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
  expect(await sessionItems(page)).toEqual({});

  await expectEmptyHoleAndWorkingPage(page);
  await context.setOffline(false);
  await reopenToForm(page);
  expect(failures).toHaveLength(1);
  expect(loads).toEqual(["/system"]);
  expect(await sessionItems(page)).toEqual({});
});

test("a sign-in chunk that fails after the visitor has left the black hole never reloads, and the next open shows the form", async ({
  page,
}) => {
  const loads = recordPageLoads(page);
  const failures = chunkFailures(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    SIGN_IN_CHUNK,
    async (route) => {
      await held;
      await route.abort();
    },
    { times: 1 },
  );
  const requested = page.waitForRequest(SIGN_IN_CHUNK);
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await requested;
  const tabs = page.getByRole("navigation", { name: "Sections" });
  await tabs.getByText("Experience", { exact: true }).click();
  await waitForArrival(page, "saturn");
  release();
  await expect.poll(() => failures.length, "the chunk failed").toBe(1);

  await tabs.getByText("How I Think", { exact: true }).click();
  await waitForArrival(page, "jupiter");
  await expect(page).toHaveURL("/thinking");
  expect(loads).toEqual(["/system"]);
  expect(await sessionItems(page)).toEqual({});

  await reopenToForm(page);
  expect(failures).toHaveLength(1);
  expect(loads).toEqual(["/system"]);
  expect(await sessionItems(page)).toEqual({});
});

for (const [label, answer] of [
  ["unreachable", (route: Route) => route.abort()],
  ["answering 503", (route: Route) => route.fulfill({ status: 503 })],
] as const) {
  test(`with the site ${label}, a sign-in chunk that fails leaves the black hole empty and never reloads`, async ({
    page,
  }) => {
    const loads = recordPageLoads(page);
    const checks: string[] = [];
    await page.route(SIGN_IN_CHUNK, (route) => route.abort());
    await page.route("**/void", (route) => {
      if (route.request().method() !== "HEAD") {
        return route.fallback();
      }
      checks.push(new URL(route.request().url()).pathname);
      return answer(route);
    });
    await page.goto("/system");
    await waitForArrival(page, "overview");
    await clickSun(page);
    await expect.poll(() => checks, "the site was checked").toEqual(["/void"]);
    await waitForSunPhase(page, "formed");
    expect(await sessionItems(page)).toEqual({});

    await expectEmptyHoleAndWorkingPage(page);
    expect(checks).toEqual(["/void"]);
    expect(loads).toEqual(["/system"]);
  });
}

test("with sessionStorage blocked, a sign-in chunk that fails leaves the black hole empty and never reloads", async ({
  page,
}) => {
  await blockSessionStorage(page);
  const loads = recordPageLoads(page);
  const failed = page.waitForEvent("requestfailed", (request) => SIGN_IN_CHUNK.test(request.url()));
  await page.route(SIGN_IN_CHUNK, (route) => route.abort());
  await page.goto("/void", { waitUntil: "commit" });
  await failed;
  expect(await sessionStorageError(page)).toBe("SecurityError");

  await expectEmptyHoleAndWorkingPage(page);
  expect(loads).toEqual(["/void"]);
});

test("with sessionStorage blocked, the sign-in still opens", async ({ page }) => {
  await blockSessionStorage(page);
  await openVoid(page);
  expect(await sessionStorageError(page)).toBe("SecurityError");
});

test("on a first open, a control focused while the form's code loads keeps its focus as the form appears", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    SIGN_IN_CHUNK,
    async (route) => {
      await held;
      await route.fallback();
    },
    { times: 1 },
  );
  const requested = page.waitForRequest(SIGN_IN_CHUNK);
  await page.goto("/system");
  await waitForArrival(page, "overview");
  await clickSun(page);
  await requested;
  await page.keyboard.press("Tab");
  const wordmark = page.getByRole("button", { name: "gahyki" });
  await expect(wordmark).toBeFocused();
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  release();
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeVisible();
  await expect(dialog.getByRole("status")).toHaveText("");
  await expect(wordmark).toBeFocused();
});
