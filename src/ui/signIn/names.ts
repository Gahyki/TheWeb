/** The first and last name rules the registration and the landing's Settings share; the server checks the rest, as the contact form's name. */

import { NAME_MAX_LENGTH } from "../../contract/registration.js";

export type NameField = "firstName" | "lastName";
export type Names = Record<NameField, string>;

export const NAME_MESSAGES = {
  ENTER_FIRST: "Enter your first name.",
  ENTER_LAST: "Enter your last name.",
  TOO_LONG: `Names can be at most ${NAME_MAX_LENGTH} characters.`,
  CHARACTERS: "Names can only use letters (accents are fine), numbers, and basic punctuation.",
} as const;

/** Both names trimmed, or the first field, in the form's order, that is empty or too long once trimmed. */
export function checkNames(first: string, last: string): { names: Names } | { error: string; invalid: NameField } {
  const names = { firstName: first.trim(), lastName: last.trim() };
  for (const [field, empty] of [
    ["firstName", NAME_MESSAGES.ENTER_FIRST],
    ["lastName", NAME_MESSAGES.ENTER_LAST],
  ] as const) {
    if (names[field] === "") {
      return { error: empty, invalid: field };
    }
    if (names[field].length > NAME_MAX_LENGTH) {
      return { error: NAME_MESSAGES.TOO_LONG, invalid: field };
    }
  }
  return { names };
}

/** The name field a VALIDATION_ERROR's message starts with, as "[body.firstName] …", or null for any other. */
export function refusedName(message: unknown): NameField | null {
  if (typeof message !== "string") {
    return null;
  }
  return message.startsWith("[body.firstName]") ? "firstName" : message.startsWith("[body.lastName]") ? "lastName" : null;
}
