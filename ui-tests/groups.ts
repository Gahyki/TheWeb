import { readdirSync } from "node:fs";

/** The UI test groups: one folder under ui-tests/ each, and one CI job each (UI_GROUP in playwright.config.ts). */
export const UI_GROUPS: readonly string[] = readdirSync(new URL(".", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

/** `value` as a group, or undefined when unset; throws on any other name. */
export function readUiGroup(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!UI_GROUPS.includes(value)) {
    throw new Error(`UI_GROUP must be one of ${UI_GROUPS.join(", ")}; got "${value}".`);
  }
  return value;
}
