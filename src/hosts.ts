// The public site and its sign-in host, which vercel.json splits by host. No imports: vite.config.ts and the tests read this too.

/** Each site and its app host: production's, and the local pair `vite preview` serves (see vite.config.ts). */
export const HOST_PAIRS = [
  { site: "www.gahyki.com", app: "app.gahyki.com" },
  { site: "site.localhost", app: "app.localhost" },
] as const;

/**
 * On a site host, the app's origin; on an app host, the site's. Any other host is "single", with /sign-in in place:
 * 127.0.0.1, localhost, and Vercel's previews, which have no sign-in API, so their form says sign-in is unavailable.
 */
export type HostRole = { role: "site"; app: string } | { role: "app"; site: string } | { role: "single" };

type Address = { protocol: string; hostname: string; port: string };

/** `host`'s origin, with the scheme and port of the address given. */
const originOf = ({ protocol, port }: Address, host: string) => `${protocol}//${host}${port ? `:${port}` : ""}`;

export function hostRole(location: Address): HostRole {
  for (const pair of HOST_PAIRS) {
    if (location.hostname === pair.site) {
      return { role: "site", app: originOf(location, pair.app) };
    }
    if (location.hostname === pair.app) {
      return { role: "app", site: originOf(location, pair.site) };
    }
  }
  return { role: "single" };
}

const [PRODUCTION, ...LOCAL] = HOST_PAIRS;

/** The local pair `hostname` is one of, if any. */
const localPairOf = (hostname: string) => LOCAL.find((pair) => hostname === pair.site || hostname === pair.app);

/** The production host whose rules `hostname` gets: a local pair's host stands for production's of the same role; any other host for itself. */
export function productionHost(hostname: string) {
  const pair = localPairOf(hostname);
  return pair ? (hostname === pair.site ? PRODUCTION.site : PRODUCTION.app) : hostname;
}

type HostCondition = { value: { eq: string } };
type HostRule = { has?: readonly HostCondition[]; missing?: readonly HostCondition[] };

/** Whether a vercel.json rule's host conditions hold on `hostname`, or on production's host for a local pair's. */
export function holdsOn(rule: HostRule, hostname: string) {
  const host = productionHost(hostname);
  return (rule.has ?? []).every((condition) => condition.value.eq === host) && (rule.missing ?? []).every((condition) => condition.value.eq !== host);
}

/** `text` with production's origins swapped for those of the local pair `location` is on, with its scheme and port; as is on any other host. */
export function forLocalPair(text: string, location: Address) {
  const pair = localPairOf(location.hostname);
  if (!pair) {
    return text;
  }
  return text
    .replaceAll(`https://${PRODUCTION.site}`, originOf(location, pair.site))
    .replaceAll(`https://${PRODUCTION.app}`, originOf(location, pair.app));
}

/**
 * A vercel.json `source` as Vercel matches it: the whole path, case-sensitive. It reads only `[\w/-]` text and
 * `(...)` or `:name(...)` groups with nothing after them, and throws on anything else, which Vercel may read otherwise.
 */
export function vercelSource(source: string) {
  // Each group, innermost first, becomes one \0, leaving the text outside them.
  let outside = source;
  while (/\([^()]*\)/.test(outside)) {
    outside = outside.replace(/\([^()]*\)/, "\0");
  }
  if (!/^(?:[\w/-]|(?::\w+)?\0)*$/.test(outside)) {
    throw new Error(`Unsupported vercel.json source: ${source}`);
  }
  return new RegExp(`^${source.replace(/:(\w+)\(/g, "(?<$1>")}$`);
}

/** A vercel.json rewrite into one of its services, which sees the request's own path. */
export type ServiceDestination = { service: string };

/**
 * A vercel.json rule's `destination` for `path`, or null if its `source` doesn't match: a path with its `:name`
 * params filled in, or the service a rewrite routes to.
 */
export function vercelDestination(rule: { source: string; destination: string }, path: string): string | null;
export function vercelDestination(rule: { source: string; destination: ServiceDestination }, path: string): ServiceDestination | null;
export function vercelDestination(
  rule: { source: string; destination: string | ServiceDestination },
  path: string,
): string | ServiceDestination | null;
export function vercelDestination({ source, destination }: { source: string; destination: string | ServiceDestination }, path: string) {
  const match = path.match(vercelSource(source));
  if (!match) {
    return null;
  }
  if (typeof destination !== "string") {
    return { service: destination.service };
  }
  return destination.replace(/:(\w+)/g, (_, name: string) => match.groups?.[name] ?? "");
}

/** The service the first of `rewrites` that holds for `hostname` and matches `path` routes to, or null: routing into a service is final. */
export function vercelService(
  rewrites: readonly ({ source: string; destination: string | ServiceDestination } & HostRule)[],
  hostname: string,
  path: string,
) {
  for (const rewrite of rewrites) {
    const destination = holdsOn(rewrite, hostname) ? vercelDestination(rewrite, path) : null;
    if (destination !== null) {
      return typeof destination === "string" ? null : destination.service;
    }
  }
  return null;
}
