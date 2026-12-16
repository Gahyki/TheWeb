import assert from "node:assert/strict";

/** A CSP's directives by name, each with its sources; a repeated directive fails, as browsers use only its first copy. */
export function cspDirectives(policy: string) {
  const entries = policy.split(";").map((directive): [string, string] => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name.toLowerCase(), sources.join(" ")];
  });
  const directives = new Map(entries);
  assert.equal(directives.size, entries.length, "repeated CSP directive");
  return directives;
}
