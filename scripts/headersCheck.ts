// npm run headers:check: after a deploy, reads the web service's headers on production's two hosts and
// compares them with vercel.json. A preview can't show them, since the rules match on www's and app's Host.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { HOST_PAIRS, holdsOn, vercelSource } from "../src/hosts.js";

type Rule = Parameters<typeof holdsOn>[0] & { source: string; headers: { key: string; value: string }[] };
type Answer = { status: number; headers: Headers; text: () => Promise<string> };
export type Fetcher = (url: string) => Promise<Answer>;

const rules: Rule[] = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")).services.web.headers;
const SCRIPT = /<script\b[^>]*\ssrc="(\/assets\/[\w.-]+\.js)"/;

/** What vercel.json's web rules set on `host` at `path`, by header name. */
export function expectedHeaders(host: string, path: string) {
  const set = new Map<string, string>();
  for (const rule of rules.filter((candidate) => vercelSource(candidate.source).test(path) && holdsOn(candidate, host))) {
    for (const { key, value } of rule.headers) {
      set.set(key, value);
    }
  }
  return set;
}

/** Names a host-conditioned rule sets: each must be exactly as expected, or absent where no rule sets it. */
const HOST_HEADERS = new Set(rules.filter((rule) => rule.has || rule.missing).flatMap((rule) => rule.headers.map(({ key }) => key)));

/** What differs between `answer` and vercel.json's rules for `url`, one line each. */
function differences(url: URL, answer: Answer) {
  if (answer.status !== 200) {
    return [`${url.href} answered ${answer.status}, not 200.`];
  }
  const problems: string[] = [];
  const expected = expectedHeaders(url.hostname, url.pathname);
  for (const key of new Set([...expected.keys(), ...HOST_HEADERS])) {
    const live = answer.headers.get(key);
    const want = expected.get(key) ?? null;
    if (live !== want) {
      const shown = (value: string | null, none: string) => (value === null ? none : JSON.stringify(value));
      problems.push(`${url.href}: ${key} is ${shown(live, "missing")}, but vercel.json sets ${shown(want, "none")}.`);
    }
  }
  return problems;
}

/** www's page, app's /sign-in and the first script www's page names, on both hosts; returns what differs. */
export async function checkHeaders(get: Fetcher, { site, app }: { site: string; app: string } = HOST_PAIRS[0]) {
  const page = new URL(`https://${site}/`);
  const answer = await get(page.href);
  const problems = differences(page, answer);
  const script = (await answer.text()).match(SCRIPT)?.[1];
  const urls = [`https://${app}/sign-in`];
  if (script) {
    urls.push(`https://${site}${script}`, `https://${app}${script}`);
  } else {
    problems.push(`${page.href} names no /assets/ script, so it isn't the web build.`);
  }
  for (const url of urls.map((text) => new URL(text))) {
    problems.push(...differences(url, await get(url.href)));
  }
  return problems;
}

async function main() {
  const problems = await checkHeaders((url) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) }));
  for (const problem of problems) {
    console.error(problem);
  }
  console.log(problems.length === 0 ? "The web service's headers match vercel.json on both hosts." : "Roll back: see above.");
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
