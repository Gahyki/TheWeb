import { createHash, randomBytes } from "node:crypto";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { CONTINUE_MESSAGES } from "../../src/ui/signIn/continue";
import { waitForSunPhase } from "../helpers";
import { API_PORT, APP, type Account, newInvite, newMember, readTestApp, type TestApp } from "./accounts";
import { AFTER_TRANSITION, appsHeading, expectLanding, keep, signIn, test } from "./appHost";

const ISSUER = `${APP}/api/oauth2`;

type Started = { url: string; state: string; nonce: string; verifier: string };

/** An app's sign-in as its server starts it: its own state, nonce and PKCE verifier, then the browser to authorize. */
function start(testApp: TestApp): Started {
  const state = randomBytes(16).toString("base64url");
  const nonce = randomBytes(16).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: testApp.clientId,
    redirect_uri: testApp.redirectUri,
    scope: "openid email",
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  return { url: `${ISSUER}/authorize?${query}`, state, nonce, verifier };
}

/** The browser on the test app's callback with a code, the app's state and TheWeb's issuer; returns the code. */
async function expectCallback(page: Page, testApp: TestApp, started: Started) {
  await page.waitForURL((url) => `${url.origin}${url.pathname}` === testApp.redirectUri, AFTER_TRANSITION);
  const back = new URL(page.url()).searchParams;
  expect([...back.keys()].sort()).toEqual(["code", "iss", "state"]);
  expect(back.get("state")).toBe(started.state);
  expect(back.get("iss")).toBe(ISSUER);
  const code = back.get("code") ?? "";
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return code;
}

/** Where authorize sends a signed-out browser for `started`: `/sign-in#continue=<request>`. Node may not resolve *.localhost, so straight to the API. */
async function detour(request: APIRequestContext, started: Started) {
  const answer = await request.get(`http://127.0.0.1:${API_PORT}/api/oauth2/authorize${new URL(started.url).search}`, { maxRedirects: 0 });
  expect(answer.status()).toBe(302);
  const location = answer.headers().location ?? "";
  expect(location).toMatch(/^\/sign-in#continue=response_type=code&/);
  return location;
}

/** The code at the token endpoint, as the test app's server sends it; Node may not resolve *.localhost, so straight to the API. */
async function exchange(request: APIRequestContext, testApp: TestApp, started: Started, code: string) {
  return request.post(`http://127.0.0.1:${API_PORT}/api/oauth2/token`, {
    headers: { authorization: `Basic ${Buffer.from(`${testApp.clientId}:${testApp.secret}`).toString("base64")}` },
    form: { grant_type: "authorization_code", code, redirect_uri: testApp.redirectUri, code_verifier: started.verifier },
  });
}

/** The ID token names `member` for this request; the backend's tests check its signature. */
function expectIdToken(idToken: string, member: Account, testApp: TestApp, started: Started) {
  const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
  expect(claims).toMatchObject({ iss: ISSUER, aud: testApp.clientId, nonce: started.nonce, email: member.email, email_verified: true, role: "member" });
}

test("signed out, an app's sign-in detours through /sign-in, and after the password and code the browser is back at the app with a code that works once", async ({
  page,
  request,
}) => {
  const testApp = readTestApp();
  const member = await newMember();
  const started = start(testApp);

  await page.goto(started.url);
  // The request is held in memory, and the fragment that brought it is gone.
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  const code = await expectCallback(page, testApp, started);

  const tokens = await exchange(request, testApp, started, code);
  expect(tokens.status()).toBe(200);
  const body = await tokens.json();
  expect(body).toMatchObject({ token_type: "Bearer", expires_in: 600, scope: "openid email" });
  expectIdToken(body.id_token, member, testApp, started);
  const again = await exchange(request, testApp, started, code);
  expect(again.status()).toBe(400);
  expect((await again.json()).error).toBe("invalid_grant");
});

test("signed in already, an app's sign-in goes straight back to the app, never to /sign-in", async ({ page, request }) => {
  const testApp = readTestApp();
  const member = await newMember();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  const visited: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      visited.push(frame.url());
    }
  });
  const started = start(testApp);
  await page.goto(started.url);
  const code = await expectCallback(page, testApp, started);
  expect(visited.every((url) => url.startsWith(`${testApp.redirectUri}?`)), visited.join(", ")).toBe(true);
  const tokens = await exchange(request, testApp, started, code);
  expect(tokens.status()).toBe(200);
  expectIdToken((await tokens.json()).id_token, member, testApp, started);
});

test("while the browser leaves for the app the page says so and draws no landing, and a page the browser kept comes back as the landing", async ({
  page,
}) => {
  const testApp = readTestApp();
  const member = await newMember();
  await page.goto(start(testApp).url);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  // The page goes back to authorize but stays, as when the browser keeps it.
  const asked = await keep(page, (url) => url.pathname === "/api/oauth2/authorize");
  await signIn(page, member);
  await expect.poll(asked, { message: "the page never went back to authorize", ...AFTER_TRANSITION }).toBe(true);
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByText(CONTINUE_MESSAGES.GOING_BACK, { exact: true })).toBeVisible();
  await expect(appsHeading(page)).toHaveCount(0);
  // Back from the app: the request was used, so the page is the landing.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expectLanding(page, member, "Member");
});

test("a page that loads signed in takes an app's request on /sign-in only, and goes straight back to the app", async ({ page, request }) => {
  const testApp = readTestApp();
  const member = await newMember();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  const started = start(testApp);
  const location = await detour(request, started);

  const visited: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      visited.push(frame.url());
    }
  });
  // On "/", loaded afresh, the landing, with the fragment left unread in the address.
  const elsewhere = `${APP}${location.replace("/sign-in", "/")}`;
  await page.goto("about:blank");
  await page.goto(elsewhere);
  await expect(appsHeading(page)).toBeVisible();
  await expect(page).toHaveURL(elsewhere);
  expect(visited.some((url) => url.startsWith(testApp.redirectUri)), visited.join(", ")).toBe(false);

  await page.goto("about:blank");
  await page.goto(`${APP}${location}`);
  const code = await expectCallback(page, testApp, started);
  expect((await exchange(request, testApp, started, code)).status()).toBe(200);
});

test("a continue value authorize didn't write is refused: after signing in, its fixed text, not the landing", async ({ page }) => {
  const member = await newMember();
  await page.goto(`${APP}/sign-in#continue=response_type%3Dcode%26client_id%3Dtest-app`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);

  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByRole("alert")).toHaveText(CONTINUE_MESSAGES.REFUSED);
  await expect(dialog.getByText(member.email, { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/sign-in`);
});

test("an invite inside an app's request goes with it unread: the sign-in form, not the invite's, then after signing in the refusal", async ({
  page,
  request,
}) => {
  const member = await newMember();
  const invite = await newInvite();
  const location = await detour(request, start(readTestApp()));
  await page.goto(`${APP}${location}&invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Sign in" });
  await expect(dialog.getByLabel("Email")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Create account" })).toHaveCount(0);
  await signIn(page, member);

  await expect(dialog.getByRole("alert")).toHaveText(CONTINUE_MESSAGES.REFUSED);
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/sign-in`);
});
