import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { REGISTER_ERRORS } from "../../../../src/contract/registration.js";
import {
  acceptableNewPassword,
  createMemberRegistration,
  REGISTER_MESSAGES,
  type RegistrationState,
} from "../../../../src/ui/signIn/memberRegistration.js";
import { NAME_MESSAGES } from "../../../../src/ui/signIn/names.js";
import type { Send } from "../../../../src/ui/signIn/requests.js";

const TOKEN = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE";
const EMAIL = "member@example.com";
// Spaces at both ends: the password is sent as typed.
const PASSWORD = " correct horse battery 42 ";
const FIRST = "Ada";
const LAST = "Lovelace";
const NAMES = { firstName: FIRST, lastName: LAST };
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const TOTP_URI = `otpauth://totp/Gahyki:member%40example.com?secret=${SECRET}&issuer=Gahyki&digits=6&period=30`;
const BACKUP_CODES = Array.from({ length: 10 }, (_, i) => `abcd${i}-efgh${i}`);
const CHECK = "/api/auth/register/check";
const START = "/api/auth/register/start";
const FINISH = "/api/auth/register/finish";

type Call = { url: string; method: string; type: string | null; body: unknown; signal?: AbortSignal };
type Answer = () => Response | Promise<Response>;

const reply =
  (status: number, body: unknown, headers: Record<string, string> = {}): Answer =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Better Auth's error body; its message is never shown. */
const refused = (status: number, code: string) => reply(status, { message: "Server words.", code });
const registerRefusal = (code: keyof typeof REGISTER_ERRORS) => refused(REGISTER_ERRORS[code].status, code);

const CHECKED = reply(200, { email: EMAIL });
const STARTED = reply(200, { totpURI: TOTP_URI });
const FINISHED = reply(200, { email: EMAIL, backupCodes: BACKUP_CODES });
const RATE_LIMITED = reply(429, { message: "Too many requests. Please try again later." }, { "X-Retry-After": "42" });
const TOO_MANY = "Too many tries. Try again in 42 seconds.";

const PASSWORD_STEP: RegistrationState = { step: "password", email: EMAIL };
const CODE_STEP: RegistrationState = { step: "code", email: EMAIL, totpURI: TOTP_URI, setupKey: SECRET };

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

const paths = (calls: Call[]) => calls.map((call) => `${call.method} ${call.url}`);

async function atPasswordStep(answers: Record<string, Answer> = {}) {
  const api = fakeApi({ [`POST ${CHECK}`]: CHECKED, ...answers });
  const flow = createMemberRegistration(TOKEN, api.send);
  assert.deepEqual(await flow.check(), PASSWORD_STEP);
  api.calls.length = 0;
  return { flow, ...api };
}

async function atCodeStep(answers: Record<string, Answer> = {}) {
  const api = await atPasswordStep({ [`POST ${START}`]: STARTED, ...answers });
  assert.deepEqual(await api.flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), CODE_STEP);
  api.calls.length = 0;
  return api;
}

/** The answers that end the invite at any step, and what each says. */
const ENDINGS = [
  ["INVALID_INVITE", REGISTER_MESSAGES.INVALID_INVITE],
  ["ALREADY_REGISTERED", REGISTER_MESSAGES.ALREADY_REGISTERED],
  ["TOO_MANY_SETUP_CODES", REGISTER_MESSAGES.TOO_MANY_CODES],
] as const;

/** Answers that are nobody's fault the person can fix: each step stays put and says registration is unavailable. */
const FAULTS: [string, Answer | undefined][] = [
  ["no reply", undefined],
  ["500 with an empty body", () => new Response("", { status: 500 })],
  ["503 from the pre-filter", reply(503, { error: "Sign-in is not configured." })],
  ["503 not built", refused(503, "NOT_BUILT")],
  ["404 from an API without the routes", reply(404, { error: "Not found." })],
  ["an HTML page", () => new Response("<!doctype html>", { status: 502, headers: { "Content-Type": "text/html" } })],
  ["400 VALIDATION_ERROR", refused(400, "VALIDATION_ERROR")],
  ["403 INVALID_ORIGIN", refused(403, "INVALID_ORIGIN")],
  ["415", reply(415, { error: "Send JSON." })],
  ["a known code with the wrong status", refused(400, "INVALID_INVITE")],
];

test("the messages for the server's codes are the contract's", () => {
  assert.equal(REGISTER_MESSAGES.INVALID_INVITE, REGISTER_ERRORS.INVALID_INVITE.message);
  assert.equal(REGISTER_MESSAGES.ALREADY_REGISTERED, REGISTER_ERRORS.ALREADY_REGISTERED.message);
  assert.equal(REGISTER_MESSAGES.INVITE_BUSY, REGISTER_ERRORS.INVITE_BUSY.message);
  assert.equal(REGISTER_MESSAGES.SETUP_NOT_STARTED, REGISTER_ERRORS.SETUP_NOT_STARTED.message);
  assert.equal(REGISTER_MESSAGES.WRONG_CODE, REGISTER_ERRORS.INVALID_SETUP_CODE.message);
  assert.equal(REGISTER_MESSAGES.TOO_MANY_CODES, REGISTER_ERRORS.TOO_MANY_SETUP_CODES.message);
  assert.equal(REGISTER_MESSAGES.PASSWORD_LENGTH, "Use 12 to 128 characters.");
});

describe("the check", () => {
  test("posts only the token, as JSON to a relative URL, and its email starts the password step", async () => {
    const { send, calls } = fakeApi({ [`POST ${CHECK}`]: CHECKED });
    const flow = createMemberRegistration(TOKEN, send);
    assert.deepEqual(flow.state, { step: "checking" });
    assert.deepEqual(await flow.check(), PASSWORD_STEP);
    assert.deepEqual(flow.state, PASSWORD_STEP);
    assert.deepEqual(calls, [{ url: CHECK, method: "POST", type: "application/json", body: { token: TOKEN } }]);
  });

  test("an invalid, used-up or ended invite ends the flow, which then sends nothing", async () => {
    for (const [code, error] of ENDINGS) {
      const api = fakeApi({ [`POST ${CHECK}`]: registerRefusal(code) });
      const flow = createMemberRegistration(TOKEN, api.send);
      assert.deepEqual(await flow.check(), { step: "ended", error }, code);
      assert.deepEqual(flow.state, { step: "ended", error }, code);
      await flow.check();
      await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
      await flow.confirm("123456");
      assert.deepEqual(paths(api.calls), [`POST ${CHECK}`], code);
    }
  });

  test("a fault or a 429 stays at the check with a message, and the check can run again", async () => {
    for (const [label, answer, error] of [
      ...FAULTS.map(([label, answer]) => [label, answer, REGISTER_MESSAGES.UNAVAILABLE] as const),
      ["429", RATE_LIMITED, TOO_MANY] as const,
      ["200 without an email", reply(200, {}), REGISTER_MESSAGES.UNAVAILABLE] as const,
      ["200 with an empty email", reply(200, { email: "" }), REGISTER_MESSAGES.UNAVAILABLE] as const,
    ]) {
      const api = fakeApi(answer ? { [`POST ${CHECK}`]: answer } : {});
      const flow = createMemberRegistration(TOKEN, api.send);
      assert.deepEqual(await flow.check(), { step: "checking", error }, label);
      api.answers[`POST ${CHECK}`] = CHECKED;
      assert.deepEqual(await flow.check(), PASSWORD_STEP, label);
      assert.equal(api.calls.length, 2, label);
    }
  });

  test("a damaged link starts ended, says so, and sends nothing", async () => {
    const api = fakeApi({ [`POST ${CHECK}`]: CHECKED });
    const flow = createMemberRegistration(null, api.send);
    const ended = { step: "ended", error: REGISTER_MESSAGES.DAMAGED_LINK };
    assert.deepEqual(flow.state, ended);
    assert.deepEqual(await flow.check(), ended);
    assert.deepEqual(api.calls, []);
  });

  test("an aborted check changes nothing, and the signal goes with the request", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const late = new AbortController();
    for (const [label, answer, signal] of [
      ["aborted before", CHECKED, aborted.signal],
      [
        "aborted while it is answered",
        () => {
          late.abort();
          return CHECKED();
        },
        late.signal,
      ],
    ] as const) {
      const api = fakeApi({ [`POST ${CHECK}`]: answer });
      const flow = createMemberRegistration(TOKEN, api.send);
      assert.deepEqual(await flow.check(signal), { step: "checking" }, label);
      assert.equal(api.calls[0].signal, signal, label);
      api.answers[`POST ${CHECK}`] = CHECKED;
      assert.deepEqual(await flow.check(), PASSWORD_STEP, label);
    }
  });
});

describe("the password step", () => {
  test("a password outside 12 to 128 characters, or a repeat that differs, is refused before sending", async () => {
    for (const [label, typed, repeat, expected] of [
      ["11 characters", "x".repeat(11), "x".repeat(11), { error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" }],
      ["129 characters", "x".repeat(129), "x".repeat(129), { error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" }],
      ["empty", "", "", { error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" }],
      ["a different repeat", PASSWORD, PASSWORD.trim(), { error: REGISTER_MESSAGES.PASSWORDS_DIFFER, invalid: "repeat" }],
      ["an empty repeat", PASSWORD, "", { error: REGISTER_MESSAGES.PASSWORDS_DIFFER, invalid: "repeat" }],
    ] as const) {
      const { flow, calls } = await atPasswordStep();
      assert.deepEqual(await flow.setPassword(typed, repeat, FIRST, LAST), { ...PASSWORD_STEP, ...expected }, label);
      assert.deepEqual(calls, [], label);
    }
  });

  test("a password holding a control character, a lone surrogate or U+FFFD is refused before sending, as the backend refuses it", async () => {
    for (const typed of [
      "correct horse\tbattery",
      "correct horse\nbattery",
      "correct horse\u0000battery",
      "correct horse\u0085battery",
      "correct horse \ud83d battery",
      "correct horse \ude00 battery",
      "correct horse battery \ud83d",
      "correct horse \ufffd battery",
    ]) {
      const { flow, calls } = await atPasswordStep();
      assert.deepEqual(
        await flow.setPassword(typed, typed, FIRST, LAST),
        { ...PASSWORD_STEP, error: REGISTER_MESSAGES.PASSWORD_CHARACTERS, invalid: "password" },
        JSON.stringify(typed),
      );
      assert.deepEqual(calls, [], JSON.stringify(typed));
    }
    // Spaces, symbols, letters beyond ASCII and a whole emoji are fine.
    for (const typed of [PASSWORD, "correct horse \ud83d\ude00 battery", "naïve café ünïcode 9!"]) {
      assert.equal(acceptableNewPassword(typed), true, typed);
    }
  });

  test("12 and 128 characters are allowed; start gets the token and the names, not the password, and its key starts the code step", async () => {
    for (const typed of ["x".repeat(12), "x".repeat(128), PASSWORD]) {
      const { flow, calls } = await atPasswordStep({ [`POST ${START}`]: STARTED });
      assert.deepEqual(await flow.setPassword(typed, typed, FIRST, LAST), CODE_STEP, `${typed.length}`);
      assert.deepEqual(flow.state, CODE_STEP);
      assert.deepEqual(calls, [{ url: START, method: "POST", type: "application/json", body: { token: TOKEN, ...NAMES } }]);
    }
  });

  test("an empty or over-long name, once trimmed, is refused before sending, in the form's order and ahead of the password", async () => {
    const long = "x".repeat(101);
    for (const [label, first, last, typed, expected] of [
      ["no first name", "", LAST, PASSWORD, { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" }],
      ["a first name of spaces", " \t ", LAST, PASSWORD, { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" }],
      ["no last name", FIRST, "", PASSWORD, { error: NAME_MESSAGES.ENTER_LAST, invalid: "lastName" }],
      ["a last name of spaces", FIRST, "\u00a0 ", PASSWORD, { error: NAME_MESSAGES.ENTER_LAST, invalid: "lastName" }],
      ["a first name of 101", long, LAST, PASSWORD, { error: NAME_MESSAGES.TOO_LONG, invalid: "firstName" }],
      ["a last name of 101", FIRST, long, PASSWORD, { error: NAME_MESSAGES.TOO_LONG, invalid: "lastName" }],
      ["both names empty", "", "", PASSWORD, { error: NAME_MESSAGES.ENTER_FIRST, invalid: "firstName" }],
      ["a long first name and an empty last one", long, "", PASSWORD, { error: NAME_MESSAGES.TOO_LONG, invalid: "firstName" }],
      ["no name and a short password", FIRST, "", "short", { error: NAME_MESSAGES.ENTER_LAST, invalid: "lastName" }],
    ] as const) {
      const { flow, calls } = await atPasswordStep({ [`POST ${START}`]: STARTED });
      assert.deepEqual(await flow.setPassword(typed, typed, first, last), { ...PASSWORD_STEP, ...expected }, label);
      assert.deepEqual(calls, [], label);
    }
    assert.equal(NAME_MESSAGES.TOO_LONG, "Names can be at most 100 characters.");
  });

  test("names are sent trimmed, up to 100 characters once trimmed, and the same ones go to finish", async () => {
    const hundred = "é".repeat(100);
    const { flow, calls } = await atPasswordStep({ [`POST ${START}`]: STARTED, [`POST ${FINISH}`]: FINISHED });
    assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, `  ${hundred} `, "\tO'Brien-Núñez\n"), CODE_STEP);
    await flow.confirm("123456");
    const names = { firstName: hundred, lastName: "O'Brien-Núñez" };
    assert.deepEqual(
      calls.map((call) => call.body),
      [
        { token: TOKEN, ...names },
        { token: TOKEN, password: PASSWORD, code: "123456", ...names },
      ],
    );
  });

  test("a name start refuses marks that field and says what names may hold; the next try sends the new names", async () => {
    for (const [field, message] of [
      ["firstName", "[body.firstName] Invalid name"],
      ["lastName", "[body.lastName] Invalid name"],
      ["firstName", "[body.firstName] Invalid name; [body.lastName] Invalid name"],
    ] as const) {
      const { flow, calls, answers } = await atPasswordStep({
        [`POST ${START}`]: reply(400, { message, code: "VALIDATION_ERROR" }),
      });
      assert.deepEqual(
        await flow.setPassword(PASSWORD, PASSWORD, "A\u{1F600}", "B"),
        { ...PASSWORD_STEP, error: NAME_MESSAGES.CHARACTERS, invalid: field },
        message,
      );
      answers[`POST ${START}`] = STARTED;
      assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), CODE_STEP, message);
      assert.deepEqual(calls.at(-1)?.body, { token: TOKEN, ...NAMES }, message);
    }
    // Any other field's refusal is the server's fault, as before.
    const { flow } = await atPasswordStep({
      [`POST ${START}`]: reply(400, { message: "[body.token] Invalid string", code: "VALIDATION_ERROR" }),
    });
    assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), { ...PASSWORD_STEP, error: REGISTER_MESSAGES.UNAVAILABLE });
  });

  test("an ending answer to start ends the flow", async () => {
    for (const [code, error] of ENDINGS) {
      const { flow } = await atPasswordStep({ [`POST ${START}`]: registerRefusal(code) });
      assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), { step: "ended", error }, code);
    }
  });

  test("busy, 429, a fault or a start without a usable key stays at the password step with a message", async () => {
    for (const [label, answer, error] of [
      ["busy", registerRefusal("INVITE_BUSY"), REGISTER_MESSAGES.INVITE_BUSY] as const,
      ["429", RATE_LIMITED, TOO_MANY] as const,
      ...FAULTS.map(([label, answer]) => [label, answer, REGISTER_MESSAGES.UNAVAILABLE] as const),
      ["200 without a URI", reply(200, {}), REGISTER_MESSAGES.UNAVAILABLE] as const,
      ["200 with another scheme", reply(200, { totpURI: `https://example.com/?secret=${SECRET}` }), REGISTER_MESSAGES.UNAVAILABLE] as const,
      ["200 with an HOTP URI", reply(200, { totpURI: `otpauth://hotp/x?secret=${SECRET}` }), REGISTER_MESSAGES.UNAVAILABLE] as const,
      ["200 without a secret", reply(200, { totpURI: "otpauth://totp/x?issuer=x" }), REGISTER_MESSAGES.UNAVAILABLE] as const,
      ["200 with an empty secret", reply(200, { totpURI: "otpauth://totp/x?secret=" }), REGISTER_MESSAGES.UNAVAILABLE] as const,
    ]) {
      const { flow, answers } = await atPasswordStep(answer ? { [`POST ${START}`]: answer } : {});
      assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), { ...PASSWORD_STEP, error }, label);
      answers[`POST ${START}`] = STARTED;
      assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), CODE_STEP, label);
    }
  });
});

describe("the code step", () => {
  test("six digits, spaces dropped, go to finish with the token, the password as typed and the names", async () => {
    for (const [typed, code] of [
      ["123456", "123456"],
      [" 654321 ", "654321"],
      ["123 456", "123456"],
      ["12 34 56", "123456"],
    ] as const) {
      const { flow, calls } = await atCodeStep({ [`POST ${FINISH}`]: FINISHED });
      assert.deepEqual(await flow.confirm(typed), { step: "done", email: EMAIL, backupCodes: BACKUP_CODES }, typed);
      assert.deepEqual(
        calls,
        [{ url: FINISH, method: "POST", type: "application/json", body: { token: TOKEN, password: PASSWORD, code, ...NAMES } }],
        typed,
      );
    }
  });

  test("anything but six digits is refused before sending", async () => {
    for (const typed of ["12345", "1234567", "12345a", "abcdef", "AbCdE-12345", "١٢٣٤٥٦", ""]) {
      const { flow, calls } = await atCodeStep();
      assert.deepEqual(
        await flow.confirm(typed),
        { ...CODE_STEP, error: REGISTER_MESSAGES.CODE_SHAPE, invalid: "code" },
        typed,
      );
      assert.deepEqual(calls, [], typed);
    }
  });

  test("a wrong code, busy, 429 or a fault stays at the code step with its key", async () => {
    for (const [label, answer, extra] of [
      ["wrong code", registerRefusal("INVALID_SETUP_CODE"), { error: REGISTER_MESSAGES.WRONG_CODE, invalid: "code" }] as const,
      ["busy", registerRefusal("INVITE_BUSY"), { error: REGISTER_MESSAGES.INVITE_BUSY }] as const,
      ["429", RATE_LIMITED, { error: TOO_MANY }] as const,
      ...FAULTS.map(([label, answer]) => [label, answer, { error: REGISTER_MESSAGES.UNAVAILABLE }] as const),
    ]) {
      const { flow, answers } = await atCodeStep(answer ? { [`POST ${FINISH}`]: answer } : {});
      assert.deepEqual(await flow.confirm("123456"), { ...CODE_STEP, ...extra }, label);
      assert.deepEqual(flow.state, { ...CODE_STEP, ...extra }, label);
      answers[`POST ${FINISH}`] = FINISHED;
      assert.deepEqual((await flow.confirm("123456")).step, "done", label);
    }
  });

  test("a failed write stays at the code step, says to try again, and a retry works", async () => {
    const { flow, answers } = await atCodeStep({ [`POST ${FINISH}`]: refused(500, "REGISTRATION_FAILED") });
    assert.deepEqual(await flow.confirm("123456"), { ...CODE_STEP, error: REGISTER_MESSAGES.FAILED });
    answers[`POST ${FINISH}`] = FINISHED;
    assert.deepEqual((await flow.confirm("123456")).step, "done");
  });

  test("an invalid invite after a finish that may have made the account says to try signing in, with the email", async () => {
    for (const [label, first, maybe] of [
      ["no reply", undefined, true],
      ["an HTML 502", () => new Response("<!doctype html>", { status: 502, headers: { "Content-Type": "text/html" } }), true],
      ["500 with an empty body", () => new Response("", { status: 500 }), true],
      ["a failed write, rolled back", refused(500, "REGISTRATION_FAILED"), false],
      ["a wrong code", registerRefusal("INVALID_SETUP_CODE"), false],
      ["429", RATE_LIMITED, false],
    ] as const) {
      const { flow, answers } = await atCodeStep(first ? { [`POST ${FINISH}`]: first } : {});
      assert.equal((await flow.confirm("123456")).step, "code", label);
      answers[`POST ${FINISH}`] = registerRefusal("INVALID_INVITE");
      assert.deepEqual(
        await flow.confirm("123456"),
        maybe
          ? { step: "ended", error: REGISTER_MESSAGES.MAYBE_REGISTERED, email: EMAIL }
          : { step: "ended", error: REGISTER_MESSAGES.INVALID_INVITE },
        label,
      );
    }
    const { flow, answers } = await atCodeStep();
    await flow.confirm("123456");
    answers[`POST ${FINISH}`] = registerRefusal("ALREADY_REGISTERED");
    assert.deepEqual(
      await flow.confirm("123456"),
      { step: "ended", error: REGISTER_MESSAGES.ALREADY_REGISTERED },
      "only an invalid invite",
    );
  });

  test("an ending answer to finish ends the flow, which then sends nothing", async () => {
    for (const [code, error] of ENDINGS) {
      const { flow, calls } = await atCodeStep({ [`POST ${FINISH}`]: registerRefusal(code) });
      assert.deepEqual(await flow.confirm("123456"), { step: "ended", error }, code);
      await flow.confirm("123456");
      await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
      await flow.check();
      assert.deepEqual(paths(calls), [`POST ${FINISH}`], code);
    }
  });

  test("a password the server refuses, or a setup it lost, goes back to the password step, and the next password is the one sent", async () => {
    for (const [code, expected] of [
      ["PASSWORD_TOO_SHORT", { error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" }],
      ["PASSWORD_TOO_LONG", { error: REGISTER_MESSAGES.PASSWORD_LENGTH, invalid: "password" }],
      ["SETUP_NOT_STARTED", { error: REGISTER_MESSAGES.SETUP_NOT_STARTED }],
    ] as const) {
      const { flow, calls, answers } = await atCodeStep({ [`POST ${FINISH}`]: refused(400, code) });
      assert.deepEqual(await flow.confirm("123456"), { ...PASSWORD_STEP, ...expected }, code);
      const next = "another password 77";
      assert.deepEqual(await flow.setPassword(next, next, "Grace", "Hopper"), CODE_STEP, code);
      answers[`POST ${FINISH}`] = FINISHED;
      await flow.confirm("123456");
      const others = { firstName: "Grace", lastName: "Hopper" };
      assert.deepEqual(
        calls.map((call) => call.body),
        [
          { token: TOKEN, password: PASSWORD, code: "123456", ...NAMES },
          { token: TOKEN, ...others },
          { token: TOKEN, password: next, code: "123456", ...others },
        ],
        code,
      );
    }
  });

  test("a name finish refuses, as after a rule changed since start, goes back to the password step on that field, and the next names are the ones sent", async () => {
    for (const field of ["firstName", "lastName"] as const) {
      const { flow, calls, answers } = await atCodeStep({
        [`POST ${FINISH}`]: reply(400, { message: `[body.${field}] Invalid name`, code: "VALIDATION_ERROR" }),
      });
      assert.deepEqual(await flow.confirm("123456"), { ...PASSWORD_STEP, error: NAME_MESSAGES.CHARACTERS, invalid: field }, field);
      assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, "Grace", "Hopper"), CODE_STEP, field);
      answers[`POST ${FINISH}`] = FINISHED;
      assert.equal((await flow.confirm("123456")).step, "done", field);
      assert.deepEqual(calls.at(-1)?.body, { token: TOKEN, password: PASSWORD, code: "123456", firstName: "Grace", lastName: "Hopper" }, field);
    }
  });

  test("a 200 is done, since the account exists, even when its body is odd", async () => {
    for (const [label, body, expected] of [
      ["no email", { backupCodes: BACKUP_CODES }, { email: EMAIL, backupCodes: BACKUP_CODES }],
      ["no codes", { email: EMAIL }, { email: EMAIL, backupCodes: [] }],
      ["codes that aren't text", { email: EMAIL, backupCodes: ["abcde-fghij", 7, null] }, { email: EMAIL, backupCodes: ["abcde-fghij"] }],
      ["not JSON", "<!doctype html>", { email: EMAIL, backupCodes: [] }],
    ] as const) {
      const { flow } = await atCodeStep({
        [`POST ${FINISH}`]: typeof body === "string" ? () => new Response(body, { status: 200 }) : reply(200, body),
      });
      assert.deepEqual(await flow.confirm("123456"), { step: "done", ...expected }, label);
    }
  });

  test("once done, nothing more is sent", async () => {
    const { flow, calls } = await atCodeStep({ [`POST ${FINISH}`]: FINISHED });
    await flow.confirm("123456");
    await flow.confirm("123456");
    await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
    await flow.check();
    assert.deepEqual(paths(calls), [`POST ${FINISH}`]);
  });
});

test("a call from the wrong step returns the current state and sends nothing", async () => {
  const checking = fakeApi({});
  const flow = createMemberRegistration(TOKEN, checking.send);
  assert.deepEqual(await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), { step: "checking" });
  assert.deepEqual(await flow.confirm("123456"), { step: "checking" });
  assert.deepEqual(checking.calls, []);

  const password = await atPasswordStep();
  assert.deepEqual(await password.flow.check(), PASSWORD_STEP);
  assert.deepEqual(await password.flow.confirm("123456"), PASSWORD_STEP);
  assert.deepEqual(password.calls, []);

  const code = await atCodeStep();
  assert.deepEqual(await code.flow.check(), CODE_STEP);
  assert.deepEqual(await code.flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST), CODE_STEP);
  assert.deepEqual(code.calls, []);
});

test("a call while another is out returns the current state and sends nothing, at each step; pending is the one out", async () => {
  const held: ((response: Response) => void)[] = [];
  const hold = () => new Promise<Response>((resolve) => held.push(resolve));
  /** Answers every request still out. */
  const answer = (response: Answer) => {
    for (const resolve of held.splice(0)) {
      resolve(response() as Response);
    }
  };
  const api = fakeApi({ [`POST ${CHECK}`]: hold, [`POST ${START}`]: hold, [`POST ${FINISH}`]: hold });
  const flow = createMemberRegistration(TOKEN, api.send);
  assert.equal(flow.pending, null);

  const checked = flow.check();
  const again = flow.check();
  assert.equal(flow.pending, checked, "so a dialog opened again shows its answer");
  answer(CHECKED);
  assert.deepEqual(await again, { step: "checking" });
  assert.deepEqual(await checked, PASSWORD_STEP);
  assert.equal(flow.pending, null);

  const started = flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
  const other = flow.setPassword("x".repeat(12), "x".repeat(12), FIRST, LAST);
  const short = flow.setPassword("short", "short", FIRST, LAST);
  assert.equal(flow.pending, started);
  answer(STARTED);
  assert.deepEqual(await other, PASSWORD_STEP);
  assert.deepEqual(await short, PASSWORD_STEP);
  assert.deepEqual(await started, CODE_STEP);
  assert.equal(flow.pending, null);

  const confirmed = flow.confirm("123456");
  const twice = flow.confirm("654321");
  const malformed = flow.confirm("12345");
  assert.equal(flow.pending, confirmed);
  answer(FINISHED);
  assert.deepEqual(await twice, CODE_STEP);
  assert.deepEqual(await malformed, CODE_STEP);
  assert.deepEqual(await confirmed, { step: "done", email: EMAIL, backupCodes: BACKUP_CODES });
  assert.equal(flow.pending, null);

  assert.deepEqual(paths(api.calls), [`POST ${CHECK}`, `POST ${START}`, `POST ${FINISH}`]);
});

test("names are the ones a start out sent, trimmed, and stay with its setup; a refused start, a finish that sends back to the password step, or an end drops them", async () => {
  // Answers the request out with `answer`, or with none fails it like a network error.
  let release: (answer?: Answer) => void = () => {};
  const held: Answer = () =>
    new Promise<Response>((resolve, reject) => {
      release = (answer) => (answer ? resolve(answer()) : reject(new TypeError("fetch failed")));
    });
  const { flow, answers } = await atPasswordStep({ [`POST ${START}`]: held, [`POST ${FINISH}`]: held });
  assert.equal(flow.names, null);
  await flow.setPassword(PASSWORD, PASSWORD, FIRST, "");
  assert.equal(flow.names, null, "refused before sending");

  // While start is out, so a dialog opened then shows what a refusal of them marks.
  const refusedStart = flow.setPassword(PASSWORD, PASSWORD, ` ${FIRST}\t`, `${LAST} `);
  await flow.setPassword(PASSWORD, PASSWORD, "Grace", "Hopper");
  assert.deepEqual(flow.names, NAMES, "not the ones a call while it is out brings");
  release(reply(400, { message: "[body.lastName] Invalid name", code: "VALIDATION_ERROR" }));
  assert.deepEqual(await refusedStart, { ...PASSWORD_STEP, error: NAME_MESSAGES.CHARACTERS, invalid: "lastName" });
  assert.equal(flow.names, null);

  for (const [label, answer] of [["a fault", undefined] as const, ["busy", registerRefusal("INVITE_BUSY")] as const]) {
    const faulted = flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
    assert.deepEqual(flow.names, NAMES, label);
    release(answer);
    assert.equal((await faulted).step, "password", label);
    assert.equal(flow.names, null, label);
  }

  const started = flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
  release(STARTED);
  assert.deepEqual(await started, CODE_STEP);
  assert.deepEqual(flow.names, NAMES, "the code step's");
  const finished = flow.confirm("123456");
  assert.deepEqual(flow.names, NAMES, "while finish is out, the ones it sent");
  release(reply(400, { message: "[body.firstName] Invalid name", code: "VALIDATION_ERROR" }));
  assert.deepEqual(await finished, { ...PASSWORD_STEP, error: NAME_MESSAGES.CHARACTERS, invalid: "firstName" });
  assert.equal(flow.names, null, "back at the password step");

  answers[`POST ${START}`] = STARTED;
  answers[`POST ${FINISH}`] = FINISHED;
  await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST);
  assert.equal((await flow.confirm("123456")).step, "done");
  assert.equal(flow.names, null, "done");

  const ending = await atPasswordStep({ [`POST ${START}`]: registerRefusal("INVALID_INVITE") });
  assert.equal((await ending.flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST)).step, "ended");
  assert.equal(ending.flow.names, null, "ended");
});

test("no state ever holds the token or the password", async () => {
  const seen: RegistrationState[] = [];
  const keep = (state: RegistrationState) => {
    seen.push(state);
  };
  const answers: [string, Answer][] = [
    [START, registerRefusal("INVITE_BUSY")],
    [START, RATE_LIMITED],
    [START, STARTED],
    [FINISH, registerRefusal("INVALID_SETUP_CODE")],
    [FINISH, refused(400, "SETUP_NOT_STARTED")],
    [START, STARTED],
    [FINISH, refused(500, "INTERNAL_SERVER_ERROR")],
    [FINISH, FINISHED],
  ];
  const api = fakeApi({ [`POST ${CHECK}`]: refused(503, "NOT_BUILT") });
  const flow = createMemberRegistration(TOKEN, api.send);
  keep(flow.state);
  keep(await flow.check());
  api.answers[`POST ${CHECK}`] = CHECKED;
  keep(await flow.check());
  keep(await flow.setPassword(PASSWORD, "different", FIRST, LAST));
  for (const [path, answer] of answers) {
    api.answers[`POST ${path}`] = answer;
    keep(path === START ? await flow.setPassword(PASSWORD, PASSWORD, FIRST, LAST) : await flow.confirm("123456"));
  }
  const ended = fakeApi({ [`POST ${CHECK}`]: CHECKED, [`POST ${START}`]: registerRefusal("INVALID_INVITE") });
  const endedFlow = createMemberRegistration(TOKEN, ended.send);
  await endedFlow.check();
  keep(await endedFlow.setPassword(PASSWORD, PASSWORD, FIRST, LAST));

  assert.deepEqual(
    [...new Set(seen.map((state) => state.step))].sort(),
    ["checking", "code", "done", "ended", "password"],
  );
  for (const state of seen) {
    const text = JSON.stringify(state);
    assert.ok(!text.includes(TOKEN), text);
    assert.ok(!text.includes(PASSWORD.trim()), text);
  }
});
