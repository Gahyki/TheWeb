import { createHash, randomBytes } from "node:crypto";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import { CONTINUE_MESSAGES } from "../../src/ui/signIn/continue";
import { waitForSunPhase } from "../helpers";
import { API_PORT, APP, type Account, newMember, readTestApp, type TestApp } from "./accounts";
import { AFTER_TRANSITION, cards, expectLanding, signIn, test } from "./appHost";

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
  await expect(cards(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/sign-in`);
});
