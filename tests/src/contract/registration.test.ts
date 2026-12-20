import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  ACCOUNT_DELETE_PATH,
  ACCOUNT_NAME_PATH,
  ACCOUNT_ROLES,
  canDeleteSelf,
  DELETE_CONFIRM,
  INVITE_DAYS,
  INVITE_FRAGMENT,
  INVITE_ROLES,
  INVITE_TOKEN,
  INVITE_TTL_MS,
  INVITE_WRONG_CODES,
  inviteLink,
  NAME_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  readInviteFragment,
  REGISTER_CHECK_PATH,
  REGISTER_ERRORS,
  REGISTER_FINISH_PATH,
  REGISTER_START_PATH,
  ROLE_LABELS,
  setupKeyOf,
  TOTP_CODE,
  TOTP_ISSUER,
} from "../../../src/contract/registration.js";

type Contract = {
  accountRoles: string[];
  inviteRoles: string[];
  roleLabels: Record<string, string>;
  passwordMinLength: number;
  passwordMaxLength: number;
  inviteDays: number;
  inviteTtlMs: number;
  inviteWrongCodes: number;
  inviteToken: string;
  totpCode: string;
  totpIssuer: string;
  inviteFragment: string;
  paths: { check: string; start: string; finish: string };
  nameMaxLength: number;
  accountPaths: { name: string; delete: string };
  deleteConfirm: string;
  errors: Record<string, { status: number; message: string }>;
};

const contract: Contract = JSON.parse(await readFile(new URL("../../../contract/registration.json", import.meta.url), "utf8"));

/** A pattern as the backend reads it; without the u flag, a JavaScript \d is [0-9] too. */
const asContract = (pattern: RegExp) => {
  assert.equal(pattern.flags, "");
  return pattern.source.replaceAll("\\d", "[0-9]");
};

test("the page's registration contract holds the backend's values", () => {
  assert.deepEqual([...ACCOUNT_ROLES], contract.accountRoles);
  assert.deepEqual([...INVITE_ROLES], contract.inviteRoles);
  assert.deepEqual({ ...ROLE_LABELS }, contract.roleLabels);
  assert.equal(PASSWORD_MIN_LENGTH, contract.passwordMinLength);
  assert.equal(PASSWORD_MAX_LENGTH, contract.passwordMaxLength);
  assert.equal(INVITE_DAYS, contract.inviteDays);
  assert.equal(INVITE_TTL_MS, contract.inviteTtlMs);
  assert.equal(INVITE_WRONG_CODES, contract.inviteWrongCodes);
  assert.equal(asContract(INVITE_TOKEN), contract.inviteToken);
  assert.equal(asContract(TOTP_CODE), contract.totpCode);
  assert.equal(TOTP_ISSUER, contract.totpIssuer);
  assert.equal(INVITE_FRAGMENT, contract.inviteFragment);
  assert.deepEqual(
    { check: REGISTER_CHECK_PATH, start: REGISTER_START_PATH, finish: REGISTER_FINISH_PATH },
    contract.paths,
  );
  assert.equal(NAME_MAX_LENGTH, contract.nameMaxLength);
  assert.deepEqual({ name: ACCOUNT_NAME_PATH, delete: ACCOUNT_DELETE_PATH }, contract.accountPaths);
  assert.equal(DELETE_CONFIRM, contract.deleteConfirm);
});

test("only the roles an invite gives may delete themselves", () => {
  assert.deepEqual(
    ACCOUNT_ROLES.filter((role) => canDeleteSelf(role)),
    [...INVITE_ROLES],
  );
  assert.equal(canDeleteSelf("owner"), false);
});

test("every refusal the page names has the backend's status and message", () => {
  for (const [code, error] of Object.entries(REGISTER_ERRORS)) {
    assert.deepEqual({ ...error }, contract.errors[code], code);
  }
});

test("asContract reads a JavaScript \\d as [0-9]", () => {
  assert.equal(asContract(/^\d{6}$/), "^[0-9]{6}$");
  assert.throws(() => asContract(/^\d{6}$/u));
});

test("an invite link's token rides in the fragment of /sign-in, and only a well-formed one is read", () => {
  const token = "a".repeat(16) + "B".repeat(16);
  const link = inviteLink("https://www.example.com", token);
  assert.equal(link, `https://www.example.com/sign-in#invite=${token}`);
  assert.equal(readInviteFragment(new URL(link).hash), token);
  for (const hash of ["", "#", "#invite=", `#invite=${token}x`, `#invite=${token.slice(1)}-`, `#other=${token}`]) {
    assert.equal(readInviteFragment(hash), null, hash);
  }
});

test("the setup key is the otpauth URI's secret", () => {
  assert.equal(setupKeyOf("otpauth://totp/x:y%40example.com?secret=ABC234&issuer=x"), "ABC234");
  assert.equal(setupKeyOf("not a uri"), null);
});
