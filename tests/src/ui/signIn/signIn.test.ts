import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { NAME_MESSAGES } from "../../../../src/ui/signIn/names.js";
import type { Send } from "../../../../src/ui/signIn/requests.js";
import { createSignIn, MESSAGES } from "../../../../src/ui/signIn/signIn.js";

const EMAIL = "owner@example.com";
// Spaces at both ends: the password is sent as typed.
const PASSWORD = " correct horse 42 ";
const TOTP_URL = "/api/auth/two-factor/verify-totp";
const BACKUP_URL = "/api/auth/two-factor/verify-backup-code";
const NAME_URL = "/api/auth/account/name";
const DELETE_URL = "/api/auth/account/delete";

type Call = { url: string; method: string; type: string | null; body: unknown; signal?: AbortSignal };
type Answer = () => Response | Promise<Response>;

const reply =
  (status: number, body: unknown, headers: Record<string, string> = {}): Answer =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Better Auth's error body. */
const refused = (status: number, code: string) => reply(status, { message: "Refused.", code });

const CODE_STEP = reply(200, { twoFactorRedirect: true, twoFactorMethods: ["totp"] });
const SIGNED_IN = reply(200, { token: "session-token", user: { id: "u1", email: EMAIL } });
const MENU = [{ href: "https://archive.gahyki.com/api/auth/sign-in", label: "Archive", description: "A small drive for your files." }];
// As the API sends it: the owner has no name until it sets one.
const OWNER = reply(200, { email: EMAIL, role: "owner", firstName: null, lastName: null, menu: MENU });
const SIGNED_IN_OWNER = { step: "signedIn", email: EMAIL, role: "owner", firstName: "", lastName: "", menu: MENU };
const RATE_LIMITED = { message: "Too many requests. Please try again later." };
const MEMBER_EMAIL = "member@example.com";
// A member's role opens no app yet.
const MEMBER = reply(200, { email: MEMBER_EMAIL, role: "member", firstName: "Ada", lastName: "Lovelace", menu: [] });
const SIGNED_IN_MEMBER = { step: "signedIn", email: MEMBER_EMAIL, role: "member", firstName: "Ada", lastName: "Lovelace", menu: [] };
/** AccountCheck's refusal body, as the account routes send it. */
const accountRefused = (status: number, code: string) => reply(status, { error: "Refused.", code });
/** A schema refusal: the field, then a reason that never echoes the value. */
const invalidBody = (message: string) => reply(400, { message, code: "VALIDATION_ERROR" });

/** Answers "METHOD url" from `answers` (changeable mid-test); anything else fails like a network error. */
function fakeApi(answers: Record<string, Answer>) {
  const calls: Call[] = [];
  const send: Send = async (url, init) => {
    const method = init?.method ?? "GET";
    const type = new Headers(init?.headers).get("Content-Type");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
    calls.push({ url, method, type, body, ...(init?.signal && { signal: init.signal }) });
    if (init?.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const answer = answers[`${method} ${url}`];
    if (!answer) {
      throw new TypeError("fetch failed");
    }
    return answer();
  };
  return { send, calls, answers };
}

async function atCodeStep(answers: Record<string, Answer> = {}) {
  const api = fakeApi({ "POST /api/auth/sign-in/email": CODE_STEP, ...answers });
  const flow = createSignIn(api.send);
  assert.deepEqual(await flow.signIn(EMAIL, PASSWORD), { step: "code" });
  api.calls.length = 0;
  return { flow, ...api };
}

const ACCOUNTS = { owner: [OWNER, SIGNED_IN_OWNER], member: [MEMBER, SIGNED_IN_MEMBER] } as const;

async function atSignedIn(answers: Record<string, Answer> = {}, who: keyof typeof ACCOUNTS = "owner") {
  const [me, expected] = ACCOUNTS[who];
  const api = await atCodeStep({ [`POST ${TOTP_URL}`]: SIGNED_IN, "GET /api/me": me, ...answers });
  assert.deepEqual(await api.flow.verify("123456"), expected);
  api.calls.length = 0;
  return api;
}

describe("the password step", () => {
  test("posts the trimmed email and the password as typed, as JSON to a relative URL, and a two-factor reply moves to the code step", async () => {
    const { send, calls } = fakeApi({ "POST /api/auth/sign-in/email": CODE_STEP });
    const flow = createSignIn(send);
    assert.deepEqual(await flow.signIn(`  ${EMAIL} `, PASSWORD), { step: "code" });
    assert.deepEqual(flow.state, { step: "code" });
    assert.deepEqual(calls, [
      { url: "/api/auth/sign-in/email", method: "POST", type: "application/json", body: { email: EMAIL, password: PASSWORD } },
    ]);
  });

  test("a wrong password marks the password; a 401 with another code is the server's fault", async () => {
    for (const [code, expected] of [
      ["INVALID_EMAIL_OR_PASSWORD", { step: "password", error: MESSAGES.WRONG_PASSWORD, invalid: "password" }],
      ["FAILED_TO_CREATE_SESSION", { step: "password", error: MESSAGES.UNAVAILABLE }],
    ] as const) {
      const flow = createSignIn(fakeApi({ "POST /api/auth/sign-in/email": refused(401, code) }).send);
      assert.deepEqual(await flow.signIn(EMAIL, PASSWORD), expected, code);
      assert.deepEqual(flow.state, expected, code);
    }
  });

  test("a password over Better Auth's 128 characters, or over the API's 10 kB body cap, is a wrong password: the owner's cannot be that long", async () => {
    for (const [label, answer, password] of [
      ["400 PASSWORD_TOO_LONG", refused(400, "PASSWORD_TOO_LONG"), "x".repeat(129)],
      ["413", reply(413, { error: "Request body is too large." }), "x".repeat(11_000)],
    ] as const) {
      const flow = createSignIn(fakeApi({ "POST /api/auth/sign-in/email": answer }).send);
      assert.deepEqual(
        await flow.signIn(EMAIL, password),
        { step: "password", error: MESSAGES.WRONG_PASSWORD, invalid: "password" },
        label,
      );
    }
  });

  test("an email the server can't parse marks the email", async () => {
    const flow = createSignIn(fakeApi({ "POST /api/auth/sign-in/email": refused(400, "INVALID_EMAIL") }).send);
    assert.deepEqual(await flow.signIn("owner", PASSWORD), {
      step: "password",
      error: MESSAGES.INVALID_EMAIL,
      invalid: "email",
    });
  });

  test("a sign-in without a code step asks /api/me for the verdict", async () => {
    const api = fakeApi({
      "POST /api/auth/sign-in/email": SIGNED_IN,
      "GET /api/me": refused(403, "two_factor_required"),
    });
    const flow = createSignIn(api.send);
    assert.deepEqual(await flow.signIn(EMAIL, PASSWORD), { step: "password", error: MESSAGES.TWO_FACTOR_NOT_SET_UP });
    assert.deepEqual(
      api.calls.map((call) => `${call.method} ${call.url}`),
      ["POST /api/auth/sign-in/email", "GET /api/me"],
    );

    api.answers["GET /api/me"] = OWNER;
    assert.deepEqual(await flow.signIn(EMAIL, PASSWORD), SIGNED_IN_OWNER);

    const unconfirmed = createSignIn(
      fakeApi({ "POST /api/auth/sign-in/email": SIGNED_IN, "GET /api/me": refused(503, "unavailable") }).send,
    );
    assert.deepEqual(await unconfirmed.signIn(EMAIL, PASSWORD), { step: "password", error: MESSAGES.UNAVAILABLE });
  });
});

describe("the code step", () => {
  test("six digits, spaces dropped, go to verify-totp and a backup code, case and hyphen kept, to verify-backup-code, trimmed, with only the code", async () => {
    for (const [typed, url, code] of [
      ["123456", TOTP_URL, "123456"],
      [" 654321 ", TOTP_URL, "654321"],
      ["123 456", TOTP_URL, "123456"],
      ["12\u00a034 56", TOTP_URL, "123456"],
      ["AbCdE-12345", BACKUP_URL, "AbCdE-12345"],
      ["\tzY9xW-8vU7t\n", BACKUP_URL, "zY9xW-8vU7t"],
    ] as const) {
      const { flow, calls } = await atCodeStep({
        [`POST ${TOTP_URL}`]: refused(401, "INVALID_CODE"),
        [`POST ${BACKUP_URL}`]: refused(401, "INVALID_BACKUP_CODE"),
      });
      await flow.verify(typed);
      assert.deepEqual(calls, [{ url, method: "POST", type: "application/json", body: { code } }], typed);
    }
  });

  test("anything else shaped is refused before sending, sparing the server's try budgets", async () => {
    for (const typed of ["12345", "1234567", "123 4567", "abcde12345", "AbCdE-1234", "AbCdE_12345", "AbC dE-12345", "١٢٣٤٥٦", ""]) {
      const { flow, calls } = await atCodeStep();
      assert.deepEqual(await flow.verify(typed), { step: "code", error: MESSAGES.CODE_SHAPE, invalid: "code" }, typed);
      assert.deepEqual(calls, [], typed);
    }
  });

  test("a wrong code, either kind, stays at the code step and marks the code", async () => {
    for (const [typed, url, code, error] of [
      ["123456", TOTP_URL, "INVALID_CODE", MESSAGES.WRONG_CODE],
      ["AbCdE-12345", BACKUP_URL, "INVALID_BACKUP_CODE", MESSAGES.WRONG_BACKUP_CODE],
    ] as const) {
      const { flow } = await atCodeStep({ [`POST ${url}`]: refused(401, code) });
      const expected = { step: "code", error, invalid: "code" };
      assert.deepEqual(await flow.verify(typed), expected, code);
      assert.deepEqual(flow.state, expected, code);
    }
  });

  test("a code step that ended (no cookie, used, or expired) or ran out of tries goes back to the password step, which can sign in again", async () => {
    for (const [status, code, error] of [
      [401, "INVALID_TWO_FACTOR_COOKIE", MESSAGES.CODE_STEP_ENDED],
      [400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", MESSAGES.TOO_MANY_CODES],
    ] as const) {
      const { flow, calls } = await atCodeStep({ [`POST ${TOTP_URL}`]: refused(status, code) });
      assert.deepEqual(await flow.verify("123456"), { step: "password", error }, code);
      assert.deepEqual(await flow.signIn(EMAIL, PASSWORD), { step: "code" }, code);
      assert.equal(calls.length, 2, code);
    }
  });

  test("a verified code asks /api/me, with no body, and its email signs in", async () => {
    const api = fakeApi({
      "POST /api/auth/sign-in/email": CODE_STEP,
      [`POST ${TOTP_URL}`]: SIGNED_IN,
      "GET /api/me": OWNER,
    });
    const flow = createSignIn(api.send);
    await flow.signIn(EMAIL, PASSWORD);
    assert.deepEqual(await flow.verify("123456"), SIGNED_IN_OWNER);
    assert.deepEqual(flow.state, SIGNED_IN_OWNER);
    assert.deepEqual(
      api.calls.map((call) => `${call.method} ${call.url}`),
      ["POST /api/auth/sign-in/email", `POST ${TOTP_URL}`, "GET /api/me"],
    );
    assert.deepEqual(api.calls[2], { url: "/api/me", method: "GET", type: null, body: null });
  });

  test("each /api/me refusal after a verified code goes back to the password step with its message; anything else is asked twice, then says the code was accepted", async () => {
    const cases: [string, Answer | undefined, string, number][] = [
      ["signed_out", refused(401, "signed_out"), MESSAGES.SESSION_LOST, 1],
      ["two_factor_required", refused(403, "two_factor_required"), MESSAGES.TWO_FACTOR_NOT_SET_UP, 1],
      ["not_allowed", refused(403, "not_allowed"), MESSAGES.NOT_ALLOWED, 1],
      ["not_configured", refused(503, "not_configured"), MESSAGES.CODE_ACCEPTED, 2],
      ["unavailable", refused(503, "unavailable"), MESSAGES.CODE_ACCEPTED, 2],
      ["no reply", undefined, MESSAGES.CODE_ACCEPTED, 2],
      ["200 without an email", reply(200, {}), MESSAGES.CODE_ACCEPTED, 2],
      ["200 without a role", reply(200, { email: EMAIL }), MESSAGES.CODE_ACCEPTED, 2],
      ["200 with an unknown role", reply(200, { email: EMAIL, role: "admin" }), MESSAGES.CODE_ACCEPTED, 2],
      ["200 with a role but no email", reply(200, { role: "owner" }), MESSAGES.CODE_ACCEPTED, 2],
      ["an email with the wrong status", reply(503, { email: EMAIL, code: "unavailable" }), MESSAGES.CODE_ACCEPTED, 2],
      ["a known code with the wrong status", refused(401, "two_factor_required"), MESSAGES.CODE_ACCEPTED, 2],
    ];
    for (const [label, answer, error, asks] of cases) {
      const { flow, calls } = await atCodeStep({
        [`POST ${TOTP_URL}`]: SIGNED_IN,
        ...(answer ? { "GET /api/me": answer } : {}),
      });
      assert.deepEqual(await flow.verify("123456"), { step: "password", error }, label);
      assert.deepEqual(
        calls.map((call) => `${call.method} ${call.url}`),
        [`POST ${TOTP_URL}`, ...Array<string>(asks).fill("GET /api/me")],
        label,
      );
    }
  });

  test("a second /api/me after a verified code counts like the first", async () => {
    for (const [label, second, expected] of [
      ["the owner", OWNER, SIGNED_IN_OWNER],
      ["a refusal", refused(403, "not_allowed"), { step: "password", error: MESSAGES.NOT_ALLOWED }],
    ] as const) {
      let asked = 0;
      const { flow } = await atCodeStep({
        [`POST ${TOTP_URL}`]: SIGNED_IN,
        "GET /api/me": () => (asked++ === 0 ? Promise.reject(new TypeError("fetch failed")) : second()),
      });
      assert.deepEqual(await flow.verify("123456"), expected, label);
      assert.deepEqual(flow.state, expected, label);
      assert.equal(asked, 2, label);
    }
  });
});

test("too many tries says how long to wait when the rate limiter's X-Retry-After says, at either step, which stays put", async () => {
  for (const [headers, error] of [
    [{ "X-Retry-After": "7" }, "Too many tries. Try again in 7 seconds."],
    [{ "X-Retry-After": "1" }, "Too many tries. Try again in 1 second."],
    [{ "X-Retry-After": "60" }, "Too many tries. Try again in 60 seconds."],
    [{ "X-Retry-After": "61" }, "Too many tries. Try again in 2 minutes."],
    [{ "X-Retry-After": "3450" }, "Too many tries. Try again in 58 minutes."],
    [{}, "Too many tries. Try again later."],
    [{ "X-Retry-After": "0" }, "Too many tries. Try again later."],
    [{ "X-Retry-After": "soon" }, "Too many tries. Try again later."],
    [{ "X-Retry-After": "1.5" }, "Too many tries. Try again later."],
  ] as const) {
    const label = JSON.stringify(headers);
    const atPassword = createSignIn(
      fakeApi({ "POST /api/auth/sign-in/email": reply(429, RATE_LIMITED, headers) }).send,
    );
    assert.deepEqual(await atPassword.signIn(EMAIL, PASSWORD), { step: "password", error }, label);

    const { flow } = await atCodeStep({ [`POST ${TOTP_URL}`]: reply(429, RATE_LIMITED, headers) });
    assert.deepEqual(await flow.verify("123456"), { step: "code", error }, label);
  }
});

test("the code lockout, which outlasts the code step, goes back to the password step, which can sign in again", async () => {
  for (const [typed, url] of [
    ["123456", TOTP_URL],
    ["AbCdE-12345", BACKUP_URL],
  ] as const) {
    const { flow, calls } = await atCodeStep({
      [`POST ${url}`]: refused(429, "ACCOUNT_TEMPORARILY_LOCKED"),
    });
    const expected = { step: "password", error: MESSAGES.LOCKED };
    assert.deepEqual(await flow.verify(typed), expected, url);
    assert.deepEqual(flow.state, expected, url);
    assert.deepEqual(await flow.signIn(EMAIL, PASSWORD), { step: "code" }, url);
    assert.equal(calls.length, 2, url);
  }
});

test("a server fault, a reply that is not JSON, or no reply at all is unavailable, at either step, which stays put", async () => {
  const faults: [string, Answer | undefined][] = [
    ["503 from the pre-filter", reply(503, { error: "Sign-in is not configured." })],
    ["500 with an empty body", () => new Response("", { status: 500 })],
    ["an HTML page", () => new Response("<!doctype html><p>Bad gateway</p>", { status: 502, headers: { "Content-Type": "text/html" } })],
    ["no reply", undefined],
  ];
  for (const [label, answer] of faults) {
    const atPassword = createSignIn(fakeApi(answer ? { "POST /api/auth/sign-in/email": answer } : {}).send);
    assert.deepEqual(await atPassword.signIn(EMAIL, PASSWORD), { step: "password", error: MESSAGES.UNAVAILABLE }, label);

    const { flow } = await atCodeStep(answer ? { [`POST ${TOTP_URL}`]: answer } : {});
    assert.deepEqual(await flow.verify("123456"), { step: "code", error: MESSAGES.UNAVAILABLE }, label);
  }
});

describe("the check at load", () => {
  test("an owner's session is signed in", async () => {
    const api = fakeApi({ "GET /api/me": OWNER });
    const flow = createSignIn(api.send);
    assert.deepEqual(await flow.check(), SIGNED_IN_OWNER);
    assert.deepEqual(flow.state, SIGNED_IN_OWNER);
    assert.deepEqual(api.calls, [{ url: "/api/me", method: "GET", type: null, body: null }]);
  });

  test("anything else changes nothing, and the signal goes with the request", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const late = new AbortController();
    const cases: [string, Answer | undefined, AbortSignal | undefined][] = [
      ["401", refused(401, "signed_out"), undefined],
      ["403", refused(403, "two_factor_required"), undefined],
      ["503", refused(503, "not_configured"), undefined],
      ["200 without an email", reply(200, {}), undefined],
      ["200 without a role", reply(200, { email: EMAIL }), undefined],
      ["200 with an unknown role", reply(200, { email: EMAIL, role: "Member" }), undefined],
      ["200 with a role that isn't one", reply(200, { email: EMAIL, role: "Premium" }), undefined],
      ["an email with the wrong status", reply(503, { email: EMAIL, code: "unavailable" }), undefined],
      ["a network failure", undefined, undefined],
      ["an aborted signal", OWNER, aborted.signal],
      [
        "an abort while it is answered",
        () => {
          late.abort();
          return OWNER();
        },
        late.signal,
      ],
    ];
    for (const [label, answer, signal] of cases) {
      const api = fakeApi(answer ? { "GET /api/me": answer } : {});
      const flow = createSignIn(api.send);
      assert.equal(await flow.check(signal), null, label);
      assert.deepEqual(flow.state, { step: "password" }, label);
      assert.deepEqual(
        api.calls.map((call) => `${call.method} ${call.url}`),
        ["GET /api/me"],
        label,
      );
      assert.equal(api.calls[0].signal, signal, label);
    }
  });

  test("a check that answers while a sign-in is out is dropped, and one asked after it sends nothing", async () => {
    let answerCheck: (response: Response) => void = () => {};
    let answerSignIn: (response: Response) => void = () => {};
    const api = fakeApi({
      "GET /api/me": () => new Promise<Response>((resolve) => (answerCheck = resolve)),
      "POST /api/auth/sign-in/email": () => new Promise<Response>((resolve) => (answerSignIn = resolve)),
    });
    const flow = createSignIn(api.send);
    const checked = flow.check();
    const signedIn = flow.signIn(EMAIL, PASSWORD);
    answerCheck(OWNER() as Response);
    assert.equal(await checked, null);
    assert.deepEqual(flow.state, { step: "password" });
    answerSignIn(CODE_STEP() as Response);
    assert.deepEqual(await signedIn, { step: "code" });
    assert.deepEqual(flow.state, { step: "code" });

    api.calls.length = 0;
    assert.equal(await flow.check(), null);
    assert.deepEqual(api.calls, []);

    const refusedOnce = fakeApi({
      "POST /api/auth/sign-in/email": refused(401, "INVALID_EMAIL_OR_PASSWORD"),
      "GET /api/me": OWNER,
    });
    const back = createSignIn(refusedOnce.send);
    assert.equal((await back.signIn(EMAIL, PASSWORD)).step, "password");
    assert.equal(await back.check(), null, "back at the password step, but touched");
    assert.deepEqual(
      refusedOnce.calls.map((call) => call.url),
      ["/api/auth/sign-in/email"],
    );
  });
});

test("premium accounts and members sign in like the owner, and the signed-in state carries the role and the names, at load and after a code", async () => {
  for (const role of ["member", "premium"]) {
    const email = `${role}@example.com`;
    const me = reply(200, { email, role, firstName: "Ada", lastName: "Lovelace", menu: MENU });
    const expected = { step: "signedIn", email, role, firstName: "Ada", lastName: "Lovelace", menu: MENU };

    const atLoad = createSignIn(fakeApi({ "GET /api/me": me }).send);
    assert.deepEqual(await atLoad.check(), expected, role);

    const { flow } = await atCodeStep({ [`POST ${TOTP_URL}`]: SIGNED_IN, "GET /api/me": me });
    assert.deepEqual(await flow.verify("123456"), expected, role);
    assert.deepEqual(await flow.signOut(), { ...expected, error: MESSAGES.SIGN_OUT_FAILED }, `${role}: a failed sign-out keeps the role`);
  }
});

test("the signed-in state carries /api/me's menu in order, keeping only items with a title, a line and a link to a path on this host or to another gahyki.com app over https", async () => {
  const item = (href: unknown, label: unknown = "Other", description: unknown = "Its line.") => ({ href, label, description });
  const kept = [
    MENU[0],
    { href: "/notes", label: "Notes", description: "Short notes." },
    { href: "https://notes.gahyki.com/", label: "Notes", description: "On its own host." },
    { href: "https://apps.gahyki.com", label: "Apps", description: "Not app." },
  ];
  const sent = [
    item(MENU[0].href, MENU[0].label, MENU[0].description),
    item("//elsewhere.example/x"),
    item("/\\elsewhere.example"),
    // A URL drops tabs and newlines, so each of these is //elsewhere.example/x.
    item("/\t/elsewhere.example/x"),
    item("/\n/elsewhere.example/x"),
    item("/\r\\elsewhere.example/x"),
    item("https://elsewhere.example/"),
    // Not another app of the owner's on its own host, as contract/app.json takes them.
    item("http://archive.gahyki.com/x"),
    item("//archive.gahyki.com/x"),
    item("HTTPS://archive.gahyki.com/x"),
    item("https://Archive.gahyki.com/x"),
    item("https://app.gahyki.com/x"),
    item("https://www.gahyki.com/"),
    item("https://gahyki.com/x"),
    item("https://a.b.gahyki.com/x"),
    item("https://archive.gahyki.com./x"),
    item("https://archive.gahyki.com.elsewhere.example/x"),
    item("https://user@archive.gahyki.com/x"),
    item("https://archive.gahyki.com@elsewhere.example/x"),
    item("https://archive.gahyki.com:443/x"),
    item("https://archive.gahyki.com/x?next=/y"),
    item("https://archive.gahyki.com/x#top"),
    item("https://archive.gahyki.com/a b"),
    item("https://archive.gahyki.com\\x"),
    item("https://archive.gahyki.com/x\n"),
    item("javascript:alert(1)"),
    { href: "/no-label", description: "Its line." },
    { href: "/no-line", label: "No line" },
    item("/numbers", 1, 2),
    { path: "/notes", label: "Notes", description: "A path, not an href." },
    null,
    "/text",
    { ...kept[1], minimumRole: "member" },
    kept[2],
    kept[3],
  ];
  for (const [label, menu, expected] of [
    ["a mixed menu", sent, kept],
    ["no menu", undefined, []],
    ["a menu that isn't a list", MENU[0], []],
  ] as const) {
    const flow = createSignIn(fakeApi({ "GET /api/me": reply(200, { email: EMAIL, role: "owner", menu }) }).send);
    assert.deepEqual(await flow.check(), { ...SIGNED_IN_OWNER, menu: expected }, label);
  }
});

test("the signed-in state keeps every page contract/app.json lists, as /api/me sends it", async () => {
  type AppPage = { href: string; label: string; description: string };
  const { appPages }: { appPages: AppPage[] } = JSON.parse(await readFile(new URL("../../../../contract/app.json", import.meta.url), "utf8"));
  const menu = appPages.map(({ href, label, description }) => ({ href, label, description }));
  assert.ok(menu.length > 0);
  const flow = createSignIn(fakeApi({ "GET /api/me": reply(200, { email: EMAIL, role: "owner", menu }) }).send);
  assert.deepEqual(await flow.check(), { ...SIGNED_IN_OWNER, menu });
});

test("the signed-in state carries /api/me's names as sent, and \"\" for one that is missing, null or not text, so an older API still signs in", async () => {
  for (const [label, sent, expected] of [
    ["both set", { firstName: "José", lastName: "O'Brien" }, { firstName: "José", lastName: "O'Brien" }],
    ["both null", { firstName: null, lastName: null }, { firstName: "", lastName: "" }],
    ["neither sent", {}, { firstName: "", lastName: "" }],
    ["only a first name", { firstName: "Ada" }, { firstName: "Ada", lastName: "" }],
    ["only a last name", { firstName: null, lastName: "Lovelace" }, { firstName: "", lastName: "Lovelace" }],
    ["numbers", { firstName: 1, lastName: 2 }, { firstName: "", lastName: "" }],
    ["other shapes", { firstName: ["Ada"], lastName: { text: "Lovelace" } }, { firstName: "", lastName: "" }],
    ["booleans", { firstName: true, lastName: false }, { firstName: "", lastName: "" }],
    ["empty text", { firstName: "", lastName: "" }, { firstName: "", lastName: "" }],
  ] as const) {
    const me = reply(200, { email: EMAIL, role: "owner", ...sent, menu: MENU });
    const atLoad = createSignIn(fakeApi({ "GET /api/me": me }).send);
    assert.deepEqual(await atLoad.check(), { ...SIGNED_IN_OWNER, ...expected }, `${label}, at load`);

    const { flow } = await atCodeStep({ [`POST ${TOTP_URL}`]: SIGNED_IN, "GET /api/me": me });
    assert.deepEqual(await flow.verify("123456"), { ...SIGNED_IN_OWNER, ...expected }, `${label}, after a code`);
    assert.deepEqual(
      await flow.signOut(),
      { ...SIGNED_IN_OWNER, ...expected, error: MESSAGES.SIGN_OUT_FAILED },
      `${label}: a failed sign-out keeps the names`,
    );
  }
});

describe("sign-out", () => {
  test("posts {} as JSON and goes back to the password step, saying so", async () => {
    const { flow, calls } = await atSignedIn({ "POST /api/auth/sign-out": reply(200, { success: true }) });
    const expected = { step: "password", notice: MESSAGES.SIGNED_OUT };
    assert.deepEqual(await flow.signOut(), expected);
    assert.deepEqual(flow.state, expected);
    assert.deepEqual(calls, [{ url: "/api/auth/sign-out", method: "POST", type: "application/json", body: {} }]);
  });

  test("a refused or lost sign-out stays signed in as the same owner", async () => {
    for (const [label, answers] of [
      ["503", { "POST /api/auth/sign-out": reply(503, { error: "Sign-in is not configured." }) }],
      ["a network failure", {}],
    ] as const) {
      const { flow } = await atSignedIn(answers);
      const expected = { ...SIGNED_IN_OWNER, error: MESSAGES.SIGN_OUT_FAILED };
      assert.deepEqual(await flow.signOut(), expected, label);
      assert.deepEqual(flow.state, expected, label);
    }
  });

  test("after a sign-out from a session found at load, a check sends nothing", async () => {
    const api = fakeApi({ "GET /api/me": OWNER, "POST /api/auth/sign-out": reply(200, { success: true }) });
    const flow = createSignIn(api.send);
    assert.deepEqual(await flow.check(), SIGNED_IN_OWNER);
    assert.deepEqual(await flow.signOut(), { step: "password", notice: MESSAGES.SIGNED_OUT });
    api.calls.length = 0;
    assert.equal(await flow.check(), null);
    assert.deepEqual(flow.state, { step: "password", notice: MESSAGES.SIGNED_OUT });
    assert.deepEqual(api.calls, []);
  });
});

describe("saving the name", () => {
  test("posts both names trimmed, as JSON, and takes the server's normalized names, saying Saved", async () => {
    const { flow, calls } = await atSignedIn({
      [`POST ${NAME_URL}`]: reply(200, { firstName: "José", lastName: "O'Brien" }),
    });
    const expected = { ...SIGNED_IN_OWNER, firstName: "José", lastName: "O'Brien", notice: MESSAGES.SAVED };
    assert.deepEqual(await flow.saveName("  Jose\u0301 ", "\tO\u2019Brien\n"), expected);
    assert.deepEqual(flow.state, expected);
    assert.deepEqual(calls, [
      { url: NAME_URL, method: "POST", type: "application/json", body: { firstName: "Jose\u0301", lastName: "O\u2019Brien" } },
    ]);
    assert.equal(MESSAGES.SAVED, "Saved.");
  });

  test("a 200 without the names keeps the ones sent, since a saved name is never empty", async () => {
    for (const [label, answer] of [
      ["no names", reply(200, {})],
      ["names that aren't text", reply(200, { firstName: null, lastName: 7 })],
      ["not JSON", () => new Response("<!doctype html>", { status: 200 })],
    ] as const) {
      const { flow } = await atSignedIn({ [`POST ${NAME_URL}`]: answer });
      assert.deepEqual(
        await flow.saveName("Grace", " Hopper "),
        { ...SIGNED_IN_OWNER, firstName: "Grace", lastName: "Hopper", notice: MESSAGES.SAVED },
        label,
      );
    }
  });

  test("an empty or over-long name, once trimmed, is refused before sending, on the first such field, keeping the names saved", async () => {
    const long = "x".repeat(101);
    for (const [label, first, last, expected] of [
      ["no first name", "", "Lovelace", { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" }],
      ["a first name of spaces", " \t\u00a0", "Lovelace", { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" }],
      ["no last name", "Ada", "", { error: NAME_MESSAGES.ENTER_LAST, invalid: "lastName" }],
      ["a last name of spaces", "Ada", "   ", { error: NAME_MESSAGES.ENTER_LAST, invalid: "lastName" }],
      ["a first name of 101", long, "Lovelace", { error: NAME_MESSAGES.TOO_LONG, invalid: "firstName" }],
      ["a last name of 101", "Ada", long, { error: NAME_MESSAGES.TOO_LONG, invalid: "lastName" }],
      ["both empty", "", "", { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" }],
      ["a long first name and no last one", long, "", { error: NAME_MESSAGES.TOO_LONG, invalid: "firstName" }],
    ] as const) {
      const { flow, calls } = await atSignedIn({ [`POST ${NAME_URL}`]: reply(200, {}) }, "member");
      assert.deepEqual(await flow.saveName(first, last), { ...SIGNED_IN_MEMBER, ...expected }, label);
      assert.deepEqual(calls, [], label);
    }
    // 100 once trimmed is allowed; the server checks the characters.
    const { flow, calls } = await atSignedIn({ [`POST ${NAME_URL}`]: reply(200, {}) });
    const hundred = "é".repeat(100);
    assert.deepEqual(await flow.saveName(` ${hundred} `, hundred), {
      ...SIGNED_IN_OWNER,
      firstName: hundred,
      lastName: hundred,
      notice: MESSAGES.SAVED,
    });
    assert.deepEqual(calls[0].body, { firstName: hundred, lastName: hundred });
    assert.equal(NAME_MESSAGES.ENTER_FIRST, "Enter your first name.");
    assert.equal(NAME_MESSAGES.ENTER_LAST, "Enter your last name.");
    assert.equal(NAME_MESSAGES.TOO_LONG, "Names can be at most 100 characters.");
  });

  test("a name the server refuses marks that field and says what names may hold; another field's refusal is a failure", async () => {
    for (const [message, expected] of [
      ["[body.firstName] Invalid name", { error: NAME_MESSAGES.CHARACTERS, invalid: "firstName" }],
      ["[body.lastName] Invalid name", { error: NAME_MESSAGES.CHARACTERS, invalid: "lastName" }],
      ["[body.firstName] Invalid name; [body.lastName] Invalid name", { error: NAME_MESSAGES.CHARACTERS, invalid: "firstName" }],
      ["[body.lastName] Too big: expected string to have <=1024 characters", { error: NAME_MESSAGES.CHARACTERS, invalid: "lastName" }],
      ["[body] Unrecognized key", { error: MESSAGES.SAVE_FAILED }],
      ["[body.firstNames] Invalid name", { error: MESSAGES.SAVE_FAILED }],
      ["Invalid name [body.firstName]", { error: MESSAGES.SAVE_FAILED }],
    ] as const) {
      const { flow } = await atSignedIn({ [`POST ${NAME_URL}`]: invalidBody(message) }, "member");
      const state = { ...SIGNED_IN_MEMBER, ...expected };
      assert.deepEqual(await flow.saveName("A\u{1F600}", "B\u{1F600}"), state, message);
      assert.deepEqual(flow.state, state, message);
    }
    const { flow } = await atSignedIn({ [`POST ${NAME_URL}`]: reply(400, { message: 7, code: "VALIDATION_ERROR" }) });
    assert.deepEqual(await flow.saveName("Ada", "Lovelace"), { ...SIGNED_IN_OWNER, error: MESSAGES.SAVE_FAILED }, "a message that isn't text");
    assert.equal(NAME_MESSAGES.CHARACTERS, "Names can only use letters (accents are fine), numbers, and basic punctuation.");
  });

  test("a session that ended goes back to the form, as after Sign out, and a check then sends nothing", async () => {
    const api = await atSignedIn({ [`POST ${NAME_URL}`]: accountRefused(401, "signed_out") });
    const expected = { step: "password", notice: MESSAGES.SIGNED_OUT };
    assert.deepEqual(await api.flow.saveName("Ada", "Lovelace"), expected);
    assert.deepEqual(api.flow.state, expected);
    api.calls.length = 0;
    assert.equal(await api.flow.check(), null);
    assert.deepEqual(api.calls, []);
  });

  test("429 says how long to wait, and any other refusal or fault says saving failed; both stay signed in with the names before", async () => {
    for (const [label, answer, error] of [
      ["429 with X-Retry-After", reply(429, RATE_LIMITED, { "X-Retry-After": "7" }), "Too many tries. Try again in 7 seconds."],
      ["429 without it", reply(429, RATE_LIMITED), "Too many tries. Try again later."],
      ["503 SAVE_FAILED", reply(503, { message: "Saving failed. Try again.", code: "SAVE_FAILED" }), MESSAGES.SAVE_FAILED],
      ["503 unavailable", accountRefused(503, "unavailable"), MESSAGES.SAVE_FAILED],
      ["403 not_allowed", accountRefused(403, "not_allowed"), MESSAGES.SAVE_FAILED],
      ["403 two_factor_required", accountRefused(403, "two_factor_required"), MESSAGES.SAVE_FAILED],
      ["403 INVALID_ORIGIN", refused(403, "INVALID_ORIGIN"), MESSAGES.SAVE_FAILED],
      ["401 with another code", refused(401, "UNAUTHORIZED"), MESSAGES.SAVE_FAILED],
      ["404 from an API without the route", reply(404, { error: "Not found." }), MESSAGES.SAVE_FAILED],
      ["an HTML page", () => new Response("<!doctype html>", { status: 502, headers: { "Content-Type": "text/html" } }), MESSAGES.SAVE_FAILED],
      ["no reply", undefined, MESSAGES.SAVE_FAILED],
    ] as const) {
      const { flow } = await atSignedIn({ ...(answer ? { [`POST ${NAME_URL}`]: answer } : {}) }, "member");
      const expected = { ...SIGNED_IN_MEMBER, error };
      assert.deepEqual(await flow.saveName("Grace", "Hopper"), expected, label);
      assert.deepEqual(flow.state, expected, label);
    }
  });

  test("after a save, a failed one or a failed sign-out keeps the saved names and drops Saved", async () => {
    const { flow, answers } = await atSignedIn({ [`POST ${NAME_URL}`]: reply(200, { firstName: "Ada", lastName: "Lovelace" }) });
    await flow.saveName("Ada", "Lovelace");
    const saved = { ...SIGNED_IN_OWNER, firstName: "Ada", lastName: "Lovelace" };
    answers[`POST ${NAME_URL}`] = reply(503, { message: "Saving failed. Try again.", code: "SAVE_FAILED" });
    assert.deepEqual(await flow.saveName("Grace", "Hopper"), { ...saved, error: MESSAGES.SAVE_FAILED });
    assert.deepEqual(await flow.saveName("", "Hopper"), { ...saved, error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" });
    assert.deepEqual(await flow.signOut(), { ...saved, error: MESSAGES.SIGN_OUT_FAILED });
  });
});

describe("deleting the account", () => {
  test("posts the contract's confirm word as JSON, and its 200 goes back to the form, saying so; a check then sends nothing", async () => {
    const api = await atSignedIn({ [`POST ${DELETE_URL}`]: reply(200, { success: true }) }, "member");
    const expected = { step: "password", notice: MESSAGES.ACCOUNT_DELETED };
    assert.deepEqual(await api.flow.deleteAccount(), expected);
    assert.deepEqual(api.flow.state, expected);
    assert.deepEqual(api.calls, [{ url: DELETE_URL, method: "POST", type: "application/json", body: { confirm: "delete" } }]);
    api.calls.length = 0;
    assert.equal(await api.flow.check(), null);
    assert.deepEqual(api.calls, []);
    assert.equal(MESSAGES.ACCOUNT_DELETED, "Account deleted.");
  });

  test("a session that ended, as after a lost 200 and a retry, goes back to the form, as after Sign out", async () => {
    const { flow } = await atSignedIn({ [`POST ${DELETE_URL}`]: accountRefused(401, "signed_out") }, "member");
    assert.deepEqual(await flow.deleteAccount(), { step: "password", notice: MESSAGES.SIGNED_OUT });
  });

  test("the owner's refusal says so, 429 how long to wait, and anything else that deleting failed; each stays signed in with the names", async () => {
    for (const [label, answer, error] of [
      [
        "403 OWNER_CANNOT_DELETE",
        reply(403, { message: "The owner account can't be deleted here.", code: "OWNER_CANNOT_DELETE" }),
        MESSAGES.OWNER_CANNOT_DELETE,
      ],
      ["429 with X-Retry-After", reply(429, RATE_LIMITED, { "X-Retry-After": "61" }), "Too many tries. Try again in 2 minutes."],
      ["429 without it", reply(429, RATE_LIMITED), "Too many tries. Try again later."],
      ["503 DELETE_FAILED", reply(503, { message: "Deleting the account failed. Try again.", code: "DELETE_FAILED" }), MESSAGES.DELETE_FAILED],
      ["503 unavailable", accountRefused(503, "unavailable"), MESSAGES.DELETE_FAILED],
      ["403 not_allowed", accountRefused(403, "not_allowed"), MESSAGES.DELETE_FAILED],
      ["403 INVALID_ORIGIN", refused(403, "INVALID_ORIGIN"), MESSAGES.DELETE_FAILED],
      ["400 VALIDATION_ERROR", invalidBody("[body.confirm] Invalid string: must match pattern /^delete$/"), MESSAGES.DELETE_FAILED],
      ["a known code with the wrong status", refused(400, "OWNER_CANNOT_DELETE"), MESSAGES.DELETE_FAILED],
      ["an HTML page", () => new Response("<!doctype html>", { status: 502, headers: { "Content-Type": "text/html" } }), MESSAGES.DELETE_FAILED],
      ["no reply", undefined, MESSAGES.DELETE_FAILED],
    ] as const) {
      const { flow } = await atSignedIn({ ...(answer ? { [`POST ${DELETE_URL}`]: answer } : {}) }, "member");
      const expected = { ...SIGNED_IN_MEMBER, error };
      assert.deepEqual(await flow.deleteAccount(), expected, label);
      assert.deepEqual(flow.state, expected, label);
    }
    assert.equal(MESSAGES.OWNER_CANNOT_DELETE, "The owner account can't be deleted here.");
    assert.equal(MESSAGES.DELETE_FAILED, "Deleting the account failed. Try again.");
  });
});

test("a call from the wrong step returns the current state and sends nothing", async () => {
  const atPassword = fakeApi({});
  const flow = createSignIn(atPassword.send);
  assert.deepEqual(await flow.verify("123456"), { step: "password" });
  assert.deepEqual(await flow.signOut(), { step: "password" });
  assert.deepEqual(await flow.saveName("Ada", "Lovelace"), { step: "password" });
  assert.deepEqual(await flow.saveName("", ""), { step: "password" }, "not even checked");
  assert.deepEqual(await flow.deleteAccount(), { step: "password" });
  assert.deepEqual(atPassword.calls, []);

  const code = await atCodeStep();
  assert.deepEqual(await code.flow.signIn(EMAIL, PASSWORD), { step: "code" });
  assert.deepEqual(await code.flow.signOut(), { step: "code" });
  assert.deepEqual(await code.flow.saveName("Ada", "Lovelace"), { step: "code" });
  assert.deepEqual(await code.flow.deleteAccount(), { step: "code" });
  assert.deepEqual(code.calls, []);

  const signedIn = await atSignedIn();
  assert.deepEqual(await signedIn.flow.signIn(EMAIL, PASSWORD), SIGNED_IN_OWNER);
  assert.deepEqual(await signedIn.flow.verify("123456"), SIGNED_IN_OWNER);
  assert.equal(await signedIn.flow.check(), null);
  assert.deepEqual(signedIn.calls, []);
});

test("a call while another is out returns the current state and sends nothing, at each step", async () => {
  const held: ((response: Response) => void)[] = [];
  const hold = () => new Promise<Response>((resolve) => held.push(resolve));
  /** Answers every request still out. */
  const answer = (response: Answer) => {
    for (const resolve of held.splice(0)) {
      resolve(response() as Response);
    }
  };
  const api = fakeApi({
    "POST /api/auth/sign-in/email": hold,
    [`POST ${TOTP_URL}`]: hold,
    "GET /api/me": OWNER,
    "POST /api/auth/sign-out": hold,
    [`POST ${NAME_URL}`]: hold,
    [`POST ${DELETE_URL}`]: hold,
  });
  const flow = createSignIn(api.send);

  const first = flow.signIn(EMAIL, PASSWORD);
  const second = flow.signIn(EMAIL, "other");
  answer(CODE_STEP);
  assert.deepEqual(await second, { step: "password" });
  assert.deepEqual(await first, { step: "code" });

  // A second code would find the code step used and end it, though the first signed in.
  const verified = flow.verify("123456");
  const again = flow.verify("654321");
  const malformed = flow.verify("12345");
  answer(SIGNED_IN);
  assert.deepEqual(await again, { step: "code" });
  assert.deepEqual(await malformed, { step: "code" });
  assert.deepEqual(await verified, SIGNED_IN_OWNER);

  // Signed in, Save, Delete account and Sign out share the one request at a time; names aren't even checked meanwhile.
  const saved = flow.saveName("Ada", "Lovelace");
  const meanwhile = [flow.saveName("Grace", "Hopper"), flow.saveName("", ""), flow.deleteAccount(), flow.signOut()];
  answer(reply(200, { firstName: "Ada", lastName: "Lovelace" }));
  const named = { ...SIGNED_IN_OWNER, firstName: "Ada", lastName: "Lovelace" };
  for (const other of meanwhile) {
    assert.deepEqual(await other, SIGNED_IN_OWNER);
  }
  assert.deepEqual(await saved, { ...named, notice: MESSAGES.SAVED });

  const deleted = flow.deleteAccount();
  const whileDeleting = [flow.deleteAccount(), flow.saveName("Grace", "Hopper"), flow.signOut()];
  answer(reply(503, { message: "Deleting the account failed. Try again.", code: "DELETE_FAILED" }));
  for (const other of whileDeleting) {
    assert.deepEqual(await other, { ...named, notice: MESSAGES.SAVED });
  }
  assert.deepEqual(await deleted, { ...named, error: MESSAGES.DELETE_FAILED });

  const signedOut = flow.signOut();
  const twice = flow.signOut();
  const whileSigningOut = [flow.saveName("Grace", "Hopper"), flow.deleteAccount()];
  answer(reply(200, { success: true }));
  for (const other of [twice, ...whileSigningOut]) {
    assert.deepEqual(await other, { ...named, error: MESSAGES.DELETE_FAILED });
  }
  assert.deepEqual(await signedOut, { step: "password", notice: MESSAGES.SIGNED_OUT });

  assert.deepEqual(
    api.calls.map((call) => `${call.method} ${call.url}`),
    [
      "POST /api/auth/sign-in/email",
      `POST ${TOTP_URL}`,
      "GET /api/me",
      `POST ${NAME_URL}`,
      `POST ${DELETE_URL}`,
      "POST /api/auth/sign-out",
    ],
  );
});
